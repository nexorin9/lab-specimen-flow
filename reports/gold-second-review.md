# 金标准双标复核报告

> 本文件由 `npm run gold:review` 从代码生成（真源：`src/gold/second-review.ts`），请勿手工编辑。
> 生成时刻：2026-12-09T14:17:22.219Z　金标准：tests/gold/cases.jsonl

## 一、复核协议

| 项 | 内容 |
|---|---|
| 复核对象 | 人工标注金标准 `tests/gold/cases.jsonl` |
| 抽样 | 分层抽样 20 例（规则写死在 `selectReviewSample()`：正样本每组取首例 + 负样本四类各 3 例、类内子分组均匀间隔） |
| 复核通道 | 独立规则复读通道（`src/gold/second-reviewer.ts`） |
| 盲读保证 | 复核入参在类型层面不含第一标注人的期望值、自用注解与解析基线（`toBlindCase()`） |
| 取数独立 | 复核通道自己按 HL7 v2.5.1 字段位取数，不调用被判定的 `src/adjudicate/*` 与 `src/binding/*` |
| 比对口径 | 三级一致：结论层 / 严格层（结论 + 错误码）/ 完全层（再加规则号集合），见 `src/gold/second-review.ts` |
| 裁决 | 记在 `tests/gold/adjudications.json`，由复核组写，不由程序推断 |

### 复核人是谁（必读）

本轮**没有院内第二位人员**参与复核。执行复核的是一条**机器化独立复读通道**：它只拿到样例材料与手册口径，自己按 HL7 字段位取数、自己按规则表走一遍，不接触第一标注人的任何期望值。

因此下面的一致率**证明的是「手册口径可以被第二次独立复读复现」**，**不等于**「两名人类标注人之间的一致率」。院内人类双标仍是交付前待办（见 `ANNOTATION.md` §2 本轮实况）。

## 二、抽样与分布

| 项 | 数值 |
|---|---:|
| 复核例数 | 20 |
| 正样本 | 8 |
| 负样本 | 12 |
| 覆盖负样本类别 | 4 / 4 |

## 三、一致率

| 级别 | 一致例数 | 一致率 | 含义 |
|---|---:|---:|---|
| 结论层 | 20 / 20 | 100.0% | 结论同类（accept / reject / hold）——这条标本能不能回传 |
| 严格层 | 20 / 20 | 100.0% | 结论一致且错误码一致——异常清单按什么聚合 |
| 完全层 | 20 / 20 | 100.0% | 再加规则号集合一致——引的是不是同一条依据 |

Cohen's kappa = 1.0000（4 类：accept / reject / hold / unsure；kappa 校正「都判拒判」这种偶然一致，0 表示与随机猜无异）。

协议门槛：严格层一致率 ≥ 0.85 —— **达标**（100.0%）。

## 四、逐例复核结果

| case_id | 复核结论 | 第一标注人 | 一致 | 修订前分歧 | 复核要点 |
|---|---|---|---|---|---|
| G-A1-01 | accept | accept | 完全 | — | 院内危急值清单读不到，但仪器未标危急 → 按非危急值放行，阈值来源缺失进异常清单 |
| G-A1-02 | accept | accept | 完全 | — | 院内危急值清单读不到，但仪器未标危急 → 按非危急值放行，阈值来源缺失进异常清单 |
| G-A2-01 | accept | accept | 完全 | — | 院内危急值清单读不到，但仪器未标危急 → 按非危急值放行，阈值来源缺失进异常清单 |
| G-A2-05 | accept | accept | 完全 | — | 项目 K 的 2 条结果完全重复，按幂等键合并为一次回传；院内危急值清单读不到，但仪器未标危急 → 按非危急值放行，阈值来源缺失进异常清单 |
| G-A2-06 | accept | accept | 完全 | — | 院内危急值清单读不到，但仪器未标危急 → 按非危急值放行，阈值来源缺失进异常清单 |
| G-A3-01 | accept | accept | 完全 | — | 双人核对签字齐备（TECH01 / TECH02） |
| G-A4-01 | accept | accept | 完全 | — | 夜间单人双次核对（第十四条（二）3 例外） |
| G-A5-01 | accept | accept | 完全 | — | 双人核对签字齐备（TECH01 / TECH02） |
| G-B1-01 | reject / BIND_SPECIMEN_CONFLICT | reject / BIND_SPECIMEN_CONFLICT | 完全 | — | R1（国卫医发〔2018〕8 号 第十条（二）3）：同一条报文的标本号须唯一。本例 OBR-3「SP-0101」与 OR |
| G-B4-01 | reject / BIND_BED_AS_IDENTITY | reject / BIND_BED_AS_IDENTITY | 完全 | — | R2（国卫医发〔2018〕8 号 第十条（二）2）：「应当至少使用两种身份查对方式，严禁将床号作为身份查对的标识。」本例 |
| G-B7-01 | reject / BIND_SINGLE_IDENTITY_ONLY | reject / BIND_SINGLE_IDENTITY_ONLY | 完全 | — | R2（国卫医发〔2018〕8 号 第十条（二）2）：「应当至少使用两种身份查对方式。」本例申请单号与标本号填成同一个号「 |
| G-C1-01 | reject / BIND_SPECIMEN_CONFLICT | reject / BIND_SPECIMEN_CONFLICT | 完全 | — | R1（国卫医发〔2018〕8 号 第十条（二）3）：试管标签条码与申请单条码须同号段且同号。本例试管标签「SP-0202 |
| G-C2-01 | reject / BIND_TEST_NOT_ON_ORDER | reject / BIND_TEST_NOT_ON_ORDER | 完全 | — | R1（国卫医发〔2018〕8 号 第十条（二）3）：回报项目须属于这张申请单。本例这张单开的项目是 K，回报的「NA」不 |
| G-C3-01 | reject / RESULT_NOT_UNIQUE | reject / RESULT_NOT_UNIQUE | 完全 | — | R1（国卫医发〔2018〕8 号 第十条（二）3）：同一标本同一项目不得出现两条取值或观察时刻不同的已审核结果。本例项目 |
| G-D1-01 | hold / ATTRIBUTION_UNRESOLVED | hold / ATTRIBUTION_UNRESOLVED | 完全 | — | R8（经验推断，进待确认清单）：告警文本须能映射到受控失败类别。本例告警「E-1130 通道 3 状态异常，请联系工程师 |
| G-D2-01 | hold / ATTRIBUTION_ANALYZER_CONTEXT_MISSING | hold / ATTRIBUTION_ANALYZER_CONTEXT_MISSING | 完全 | 口径理解 | R8（经验推断，进待确认清单）：告警码「A-402」呈型号专属形态，而本次运行未登记仪器型号，无法判定该码对应哪个受控失 |
| G-D3-01 | hold / CRITICAL_THRESHOLD_SOURCE_MISSING | hold / CRITICAL_THRESHOLD_SOURCE_MISSING | 完全 | — | R6（国卫医发〔2018〕8 号 第十四条（二）2）：危急值阈值以本院清单为准，清单读不到时不出判定。本例院内危急值清单 |
| G-E1-01 | reject / RESULT_NOT_FINAL | reject / RESULT_NOT_FINAL | 完全 | — | R7（HL7 v2.5.1 ORU^R01，字段细节属经验推断）：OBX-11 结果状态须为 F / C。本例第 1 条 |
| G-E3-01 | reject / RESULT_NOT_FINAL | reject / RESULT_NOT_FINAL | 完全 | — | R7（HL7 v2.5.1 ORU^R01，字段细节属经验推断）：OBX-11 结果状态须为 F / C。本例第 1 条 |
| G-E5-01 | reject / RESULT_NOT_FINAL | reject / RESULT_NOT_FINAL | 完全 | — | R7（HL7 v2.5.1 ORU^R01，字段细节属经验推断）：OBX-11 结果状态须为 F / C。本例第 1 条 |

## 五、分歧逐条说明与裁决

第一遍复读（手册修订前）共发现 **1** 条分歧，逐条裁决并补了口径；补完后复跑，逐条收敛（下表「修订后」列即复跑结果）。

### G-D2-01（负样本·应判不出·缺仪器型号上下文）

| 项 | 内容 |
|---|---|
| 第一标注人 | hold / ATTRIBUTION_ANALYZER_CONTEXT_MISSING（规则 R8） |
| 复核通道（修订前） | hold / ATTRIBUTION_UNRESOLVED |
| 复核通道（修订后） | hold / ATTRIBUTION_ANALYZER_CONTEXT_MISSING（规则 R8） |
| 分歧类型 | 口径理解 |
| 分歧原因 | 手册 §4.6 列了 ATTRIBUTION_ANALYZER_CONTEXT_MISSING 与 ATTRIBUTION_UNRESOLVED 两个码，但没写「什么情况下用哪个」。第一标注人按「A-402 是型号专属告警码 + 本次运行未登记仪器型号」判型号上下文缺失；复核通道按「告警文本未命中任何受控类别」判语义不明 —— 同一个码，两种读法。 |
| 裁决口径 | 告警码呈型号标识形态（字母前缀 + 数字/字母后缀，如 A-402 / AU-9A2 / MODULE-7；纯十六进制错误码 0x81 不算此形态）且本次运行未登记仪器型号 → ATTRIBUTION_ANALYZER_CONTEXT_MISSING（型号上下文缺失，判不出类别）；其余语义不明的告警 → ATTRIBUTION_UNRESOLVED（归 unknown 并转人工）。两个码都判「不出结论、不放行」，差别只在异常清单里的归因分组：一个是「上下文没带够」，一个是「话没说清」，现场复盘要分开看。 |
| 裁决依据 | ANNOTATION.md §8 第 9 条（新增，属经验推断）+ R8 规则注册表（src/adjudicate/rules.ts，inferred=true，进待确认清单）；旁证为国卫医发〔2018〕8 号 第十四条（二）1「信息传递各环节无缝衔接且可追溯」—— 型号上下文没带，事后无法复核该码含义，故一律不猜。 |

## 六、手册修订前 / 修订后的对照

| 口径 | 结论层一致率 | 严格层一致率 | 分歧条数 |
|---|---:|---:|---:|
| 手册修订前（第一遍复读） | 100.0% | 95.0% | 1 |
| 手册修订后（本次） | 100.0% | 100.0% | 0 |

第一遍复读的分歧逐条写进了第五节，并据此补了 `ANNOTATION.md` 的边界口径；补完后重跑，分歧逐条收敛。**改口径，不迁就** —— 改的是手册，不是期望值。

## 七、定向补录（不在 20 例协议样本内）

分层抽样覆盖的是「哪一组容易读错」，**定向补录**覆盖的是「ANNOTATION.md §8 已经挂着待确认、而样例恰好踩到的那些点」——G-A2-03 / G-B4-02 / G-C2-03 / G-C3-04。这四条**不计入**上面的 20 例一致率，单独列。

| case_id | 手册修订前 | 手册修订后 | 第一标注人 | 修订前分歧类型 |
|---|---|---|---|---|
| G-A2-03 | reject / RESULT_NOT_FINAL | accept | accept | 标注遗漏 |
| G-B4-02 | reject / BIND_SPECIMEN_MISSING | reject / BIND_BED_AS_IDENTITY | reject / BIND_BED_AS_IDENTITY | 口径理解 |
| G-C2-03 | reject / BIND_TEST_CODE_UNKNOWN | reject / BIND_TEST_CODE_UNKNOWN | reject / BIND_TEST_CODE_UNKNOWN | — |
| G-C3-04 | reject / BIND_TEST_CODE_UNKNOWN | reject / BIND_TEST_CODE_UNKNOWN | reject / BIND_TEST_CODE_UNKNOWN | — |

定向补录一致率：手册修订前严格层 50.0% → 修订后 100.0%。

**G-A2-03** —— 标注遗漏：第一标注人的自用注解写明「取已审核的 C，P 条被取代留痕」，解析基线 observation_count 也只数了更正的 C 条；但手册 §4.3 只写了「每条观测独立判定」，没成文「初步态被更正态取代」这条取代关系。复核通道按 §4.3 字面读，把 OBX-11=P 的那条也当成一条独立观测 → 判它不进回传队列 → 整条标本的结论成了拒判。

- 裁决口径：同一标本同一项目：先到一条初步态（P）观测、后到一条同项目且已审核（F/C）、观察时刻不早于前者的观测 → 初步态那条被取代，不单独成观测、不单独判 R7；取更晚的已审核结果判 R7。取代关系补进 §4.3；解析基线的 observation_count 按取代后的有效观测数计；被取代的初步结果仍须留痕（不删、不当一次回传）。
- 裁决依据：HL7 v2.5.1 ORU^R01「同一项目的多条 OBX 以结果状态（P / F / C）与观察时刻区分初步与更正」的语义（外部标准，字段细节属经验推断）+ ANNOTATION.md §4.3 补充口径；旁证为国卫医发〔2018〕8 号 第十四条（二）1「信息传递各环节无缝衔接且可追溯」—— 被取代的初步结果要留痕，但不得当成一次要回传的结果。

**G-B4-02** —— 口径理解：标本号与申请单号都缺、只剩床号时，第一标注人判 BIND_BED_AS_IDENTITY（以床号作唯一标识，R2），复核通道按 R1 规则表的次序先判「标本号缺失」→ BIND_SPECIMEN_MISSING。两条规则都成立，判哪个优先，手册没写。

- 裁决口径：违规性质优先于缺项细节 —— 当报文缺标本号或缺申请单号、而床号在场（PV1-3 带床位组件）时，一律先判 BIND_BED_AS_IDENTITY（R2），不再细分为「缺标本号 / 缺申请单号」；两种缺项合并为同一条违规，现场看的本来就是同一件事：拿床号回传。标本号与申请单号都在、只是与 HIS 侧对不上时，才回到 R1 的各类冲突码。
- 裁决依据：国卫医发〔2018〕8 号 第十条（二）2「应当至少使用两种身份查对方式，严禁将床号作为身份查对的标识」+ ANNOTATION.md §4.7 错误码优先级表（新增）；与 §8 第 1 条（PV1-3 床号组件位次）一并复核。


## 八、取字段对照（复核通道 vs 标注人解析基线）

以下字段两边取法不同 —— 这是**取数**差异，不是判定差异，单独列出来供人核对：

| case_id | 字段 | 复核通道 | 标注人基线 |
|---|---|---|---|
| G-A2-05 | observation_count | 2 | 1 |
| G-B4-01 | bed_no | 12病室 | 12床 |
| G-C1-01 | specimen_no | SP-0201 | SP-0202 |
| G-C3-01 | observation_count | 2 | 1 |

## 九、回流复核队列（任务 53）

**回流复核**解决的是「改完规则之后，有些样例的期望值本身可能有问题」这件事 ——
正确做法是把它退回复核流程重新读一遍，**不靠改规则迁就一个可能错的标注**
（`ANNOTATION.md` §7.2「改口径，不迁就」）。

本轮回流 **5** 例，来自 `tests/gold/re-review-queue.json`：

| case_id | 回流原因 | 依据 | 复核结论 | 复核通道 | 一致 |
|---|---|---|---|---|---|
| G-D1-02 | 失败归因子集样例，从未进入双标复核的 20 例协议样本，也不在定向补录名单里 —— 第一标注人的期望值未经第二次独立复读。 | tests/gold/ANNOTATION.md §11.1 抽样规则、§7.2 争议处理流程 | hold / ATTRIBUTION_UNRESOLVED | hold / ATTRIBUTION_UNRESOLVED | 完全一致 |
| G-D1-03 | 失败归因子集样例，从未进入双标复核的 20 例协议样本，也不在定向补录名单里 —— 第一标注人的期望值未经第二次独立复读。 | tests/gold/ANNOTATION.md §11.1 抽样规则、§7.2 争议处理流程 | hold / ATTRIBUTION_UNRESOLVED | hold / ATTRIBUTION_UNRESOLVED | 完全一致 |
| G-D1-04 | 失败归因子集样例，从未进入双标复核的 20 例协议样本，也不在定向补录名单里 —— 第一标注人的期望值未经第二次独立复读。 | tests/gold/ANNOTATION.md §11.1 抽样规则、§7.2 争议处理流程 | hold / ATTRIBUTION_UNRESOLVED | hold / ATTRIBUTION_UNRESOLVED | 完全一致 |
| G-D2-02 | 失败归因子集样例，从未进入双标复核的 20 例协议样本，也不在定向补录名单里 —— 第一标注人的期望值未经第二次独立复读。（v2 首跑正是在这一例上翻的车：手册 §8 第 9 条把 `MODULE-7` 明确列为型号标识形态，而实现里的正则要求后缀至少 2 位，对不上。） | tests/gold/ANNOTATION.md §8 第 9 条、§11.1 抽样规则、§7.2 争议处理流程 | hold / ATTRIBUTION_ANALYZER_CONTEXT_MISSING | hold / ATTRIBUTION_ANALYZER_CONTEXT_MISSING | 完全一致 |
| G-D2-03 | 失败归因子集样例，从未进入双标复核的 20 例协议样本，也不在定向补录名单里 —— 第一标注人的期望值未经第二次独立复读。 | tests/gold/ANNOTATION.md §11.1 抽样规则、§7.2 争议处理流程 | hold / ATTRIBUTION_ANALYZER_CONTEXT_MISSING | hold / ATTRIBUTION_ANALYZER_CONTEXT_MISSING | 完全一致 |

回流样例一致率：结论层 5/5（100.0%）· 严格层 5/5（100.0%）· 完全层 5/5。


## 十、局限

- 复核通道是**机器化独立复读**，**不是院内第二位人员**：它证明口径可复现，不替代院内真人双标；
- 复核通道与第一标注人读的是同一本手册，手册没写的地方两边都会漏 —— 分歧只能暴露**已经被样例踩到**的缺口；
- 金标准是开发期按规则口径编写的边界样例，不是院内真实数据（`ANNOTATION.md` §3）；
- 本轮复核不改任何 `expected_*` 期望值；改的只有手册口径与样例表述的裁决记录。
