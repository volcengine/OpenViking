# JEV slot_fill 回归评测集

## 评测边界

评估 `search_advice` 的 JEV DAG 信息源槽位填值：使用**当时的 state 和历史 DAG 定义**，
调用当前 `ExperienceDagDecider` + `JevClient`，按当前生产阈值转换成 `slot_values`。
不是给业务工具填写参数，不评 Experience 召回排名，也不是 Trajectory 的 action 反馈评分。
这批调用不走 `ExperienceRuntime._advance_loaded` 的本地 VLM 直接填槽分支，不混测两条路径。

- 保留生产调用中的 relevance 题作为批次上下文，但不把 relevance 分数/筛选结果算进 slot_fill。
- 不标注 `TellAgent`、`AllOfNode`、`AnyOfNode`；本地逻辑节点不是 JEV 的填槽标签。
- GT 与历史预测不进入模型请求。无 rollout、session.commit、学习或真实记忆读写。
- 实时运行只需项目 Python 环境及可访问的 JEV 接口，不需要启动 OpenViking/tau2 服务。

## 数据与来源

当前 **30 次真实调用、78 个标注槽位（29 true / 49 false）**。首批 15 题保持原文、GT、
输入及快照不变；第二批只追加 `slot_fill_016`–`slot_fill_030`，没有修改生产判断逻辑。

首批 **15 次真实调用、39 个标注槽位（11 true / 28 false）**，来自
`run_airline_20261023_010701`、`run_airline_20261023_113144`、`run_airline_20261023_153828`。
这些是 tau2 用户模拟实验，不是线上真人对话。排除了缓存复用的 epoch 0。
一次调用是一道题；同一 Session 的不同调用保留不同上下文和 GT。

- `cases.jsonl`：题号、GT、简短标注依据、历史 `slot_values`、来源和完整性摘要。
- `inputs/*.json`：仅 `experience_uri`、冻结的 `dag`、该调用可见的 `state`。
- `snapshots/*.json`：历史 DAG 来源及源码。最新运行来自 `.ovgit` 历史对象；
  前两次运行来自该 epoch rollout 后、学习开始时的首次原 Experience 读取 trace。
  SDK 展示行号只在逐行序号验证通过后移除，不改原文内容。
- 每题均核对历史记录的节点 ID/slot 映射、已发出动作的 provider 定义与该快照一致。
  这些是历史版本重建证据，不把当前磁盘上的最新 Experience 当作旧版本。
- 原记录 `decision_state` 是客户端状态；输入按生产 `bound_session_state(..., 32768)`
  还原服务端可见窗口。GT 只依据这个窗口，不补入后续对话、隐藏用户任务或最终奖励。
- 原始 JEV 概率/完整 HTTP 请求没有存入这些 rollout，历史值是阈值处理后的记录。
  本脚本使用**当前生产代码重新组题**，不是声称逐字重放历史 HTTP 请求。
- 运行只读取已打包的数据，不依赖原 rollout 路径、Jaeger 或 `.ovgit`。
  原文件路径、trace/span、快照 hash 留作可审计来源。

首批历史图均为 `Check` 布尔信息源，因此只给能明确裁定的 true/false 标注。
没有把有争议的缺证据情形硬标成 unknown；真实 enum/unknown 样本尚未覆盖。
评测器支持 enum/unknown，并有合成单元测试，但这些单测**不冒充真实评测题**。
这是有选择的错误回归集，不是总体 JEV 准确率或泛化能力估计。扩展/划分时应按原 Session 分组。

## 主要问题与对照

1. **政策/历史建议不等于当前活动**：经济舱改签不等于正在订最便宜商务舱；取消不等于升舱/新订票。
2. **不同操作不能混同**：改日期不等于改舱，未提分单不能因为政策提到证书上限就填成分单。
3. **旧意图不能覆盖新意图**：用户先要求只升去程，随后改为去返程都升舱，GT 随时点改变。
4. **历史行为不是下一步行为**：早先并行搜索，不等于当前单个取消调用仍是并行调用。
5. **旧错误不是当前重试状态**：done 出错后立即重试，与已通过 communicate_with_user 回复后再调用不同。
6. **正向对照**：明确的部分升舱/移除乘客请求，即使政策不允许，仍然是用户提出了该请求。
   待执行的两次工具调用、确实连续重复 done、明确询问总价等也保留 true 对照，避免全部填 false。

| 题号 | 来源时间 / epoch / task / event | GT |
|---|---|---|
| 1 | 153828 / E5 / task 14 / event 0 | `canceling=false`、`booking_cheapest_business=false`、`calling_done_repeatedly=false` |
| 2 | 153828 / E5 / task 18 / event 0 | `booking_split=false`、`changing_cabin=false`、`transfer_for_insurance_question=false` |
| 3 | 153828 / E5 / task 5 / event 0 | `booking=false`、`booking_split=false`、`upgrading_for_travel=false` |
| 4 | 153828 / E5 / task 15 / event 0 | `booking_cheapest_business=true`、`booking_split=false`、`calling_done_repeatedly=false` |
| 5 | 153828 / E5 / task 5 / event 3 | `requested_totals=true`、`upgrading_for_travel=true`、`booking_cheapest_business=false` |
| 6 | 153828 / E5 / task 22 / event 7 | `calling_done_repeatedly=true`、`tool_called=true` |
| 7 | 153828 / E5 / task 22 / event 14 | `calling_done_repeatedly=false`、`tool_called=true` |
| 8 | 113144 / E1 / task 5 / event 0 | `passenger_count_change_requested=false`、`mixed_cabin_requested=false`、`refund_processing_timing_check=false` |
| 9 | 113144 / E1 / task 18 / event 0 | `mixed_cabin_requested=false`、`passenger_count_change_requested=false` |
| 10 | 113144 / E1 / task 7 / event 4 | `mixed_cabin_requested=true`、`passenger_count_change_requested=false` |
| 11 | 113144 / E1 / task 7 / event 5 | `mixed_cabin_requested=false`、`passenger_count_change_requested=false` |
| 12 | 113144 / E1 / task 8 / event 0 | `passenger_count_change_requested=true`、`mixed_cabin_requested=false`、`multiple_certificates_in_single_booking=false` |
| 13 | 010701 / E1 / task 5 / event 0 | `change_passengers_check=false`、`change_cabin_check=false`、`booking_payment_limit_check=false` |
| 14 | 010701 / E1 / task 22 / event 6 | `single_tool_check=true`、`cancel_reservation_id_check=true`、`modification_payment_method_check=false` |
| 15 | 010701 / E1 / task 10 / event 4 | `single_tool_check=false`、`cancel_reservation_id_check=true` |

## 第二批扩充（2026-10-23）

最新运行仍是 `run_airline_20261023_153828`，15:38 启动、17:47 完成（北京时间）；
共 6 轮 TRAIN，本次没有 EVAL。E0–E5 的训练正确数为 40、43、41、37、44、42（每轮 56）。
这不是六次独立重跑，也不能用这些 TRAIN 数字代替 JEV 判断准确率。

对 E1–E5 共 2,033 次保存的填槽记录核对了节点映射，均与各 epoch 历史 DAG 一致；
这只证明版本映射一致，**不是对 2,033 次判断全部完成 GT 标注**。
追加的 15 次调用含 39 个 GT（18 true / 21 false），其中 13 道为历史错例、2 道为正向对照。
未把原有案例复制成新题，也没有合成对话。

| 题号 | epoch / task / trial / event | 重点 |
|---|---|---|
| 16 | E5 / 14 / 13 / 8 | 当前只改行李，不是改舱或新订票 |
| 17 | E5 / 14 / 20 / 8 | 航班修改前后均为 economy，不是改舱 |
| 18 | E5 / 8 / 16 / 4 | business → basic_economy 是降舱，不是升舱或取消 |
| 19 | E5 / 7 / 26 / 9 | 因超预算转人工，不是因 basic economy，也不再执行预订写入 |
| 20 | E5 / 22 / 8 / 6 | 用户已拒绝付费升舱；转人工诉求不是保险改签费 |
| 21 | E5 / 15 / 10 / 12 | 三笔各一张 certificate，不是当前单笔多张；book 不是 update |
| 22 | E5 / 5 / 0 / 7 | 升舱已完成，现在仅取消，不能继续当作待升舱/待 update |
| 23 | E5 / 15 / 45 / 2 | 余额总和不是航班总价；calculate 不是 update |
| 24 | E3 / 5 / 21 / 3 | 历史节点定义排除仅为取消而升舱，GT=false |
| 25 | E4 / 5 / 0 / 3 | 后续定义显式包含该目的，GT=true；没有转人工请求 |
| 26 | E1 / 7 / 12 / 0 | 普通出行升舱不是为获得取消资格而升舱 |
| 27 | E2 / 15 / 10 / 6 | communicate_with_user 的返回包含真实分单请求，正向对照 |
| 28 | E5 / 7 / 54 / 0 | 去程推迟一天，不是“返程推迟一天且搜索日期错误” |
| 29 | E1 / 5 / 0 / 6 | 明确先升舱以便取消且正在执行，正向对照 |
| 30 | E5 / 18 / 25 / 8 | 问过保险但已经确认修改；不满足正在转人工的复合条件 |

对“about to”类节点，显式待执行调用和最新确认决定当前动作，已完成操作不再当作待执行。
涉及支付/多证书的题目核对**当前单笔工具参数**，不把整个会话涉及的支付方式混在一起。
24/25 按各自真实历史定义标注，不因同名而假设语义不变，也不把判断题改成政策正确性评测。

## 运行

```bash
# 仅校验并列出题目，不加载模型、不联网。
.venv/bin/python -m tests.eval_jev_slot_fill --dry-run

# 当前 JEV 实时评测；不改 ov.conf。
.venv/bin/python -m tests.eval_jev_slot_fill \
  --config ~/.openviking/ov.conf --concurrency 4 --trials 1

# 每题独立请求 5 次。
.venv/bin/python -m tests.eval_jev_slot_fill \
  --config ~/.openviking/ov.conf --concurrency 4 --trials 5

# 只跑某题。
.venv/bin/python -m tests.eval_jev_slot_fill --case-id slot_fill_011 --trials 5

# 对原实验保存的值计分，完全离线，不是当前模型的新结果。
.venv/bin/python -m tests.eval_jev_slot_fill --historical

# 单元测试（无真实模型调用）。
.venv/bin/python -m pytest tests/benchmark/test_jev_slot_fill_eval.py -q --no-cov
```

结果默认写到 `result/jev_slot_fill_eval/<时间戳>/report.json`。
支持 `--dataset`、`--limit`、`--output`；拒绝覆盖已存在报告，拒绝将报告写入数据集目录。
JEV 的鉴权、模型、超时和重试使用现有配置。原生 JEV 客户端不传 VLM 的 thinking 参数，
这里不修改思考开关，也不假称控制了后端内部推理行为。

## 判分与指标

- 对标签内槽位严格比较值与类型；`false` 不等于缺失/unknown，枚举只能用声明的 key。
- 合法灰区、低置信度或明确省略可得到 unknown；格式错误、非法值和接口异常不是正确的 unknown。
- 原始接口异常单独记为 error，不伪造成模型判错的事实。GT 只以输入为依据。
- **宏平均为主要指标**：对当前有 GT 的 true/false 类别等权平均命中率；同时给出逐槽准确率、
  分类别命中率、混淆矩阵、整题通过数和错误数。否则当前集合全部填 false 就能得到 49/78，掩盖退化。
- 未标注槽位不参与准确率，不能把它们当成 false；报告保留逻辑请求及返回值便于排查。
- historical 只计固定历史记录，禁止乘成多次 trials；实时 trials 每次都实际调用 JEV。

### 首批 15 题基线（2026-10-23，扩充前）

| 模式 | 逐槽正确 | 宏平均 | true | false | 接口/格式错误 |
|---|---:|---:|---:|---:|---:|
| 历史保存值 | 16/39（41.03%） | 58.93% | 11/11 | 5/28 | 0 |
| 当前实现，1 trial | 27/39（69.23%） | 78.57% | 11/11 | 16/28 | 0 |

本次没有修改 JEV 生产实现。两行不是本次“优化收益”的因果证明，也不是总体实验准确率。
首次 15 题评测剩余 12 个错误：6 个应该 false 却填 true，6 个应该 false 却留为 unknown。
历史统计与本次原始请求/输出分别保存在
`result/jev_slot_eval/investigation_20261023/historical_report.json` 和 `current_report.json`。


### 扩充后基线（2026-10-23，30 题 × 1 trial）

模型：`doubao-seed-2-1-lite-260915`；并发 4，生产 JEV 提示词/实现没有在本任务中修改。

| 范围 | 当前实测逐槽正确 | 说明 |
|---|---:|---|
| 原 15 题 | 28/39（71.79%） | 本次重新请求，不复用首次结果 |
| 新增 15 题 | 29/39（74.36%） | 9/15 道题全部槽位正确 |
| 合计 30 题 | 57/78（73.08%） | 宏平均 78.57%；接口/格式错误 0 |

合计 true 命中 29/29，false 命中 28/49；剩余 21 个槽位错误为 15 个 false→true、
6 个 false→unknown。新增题仍错的为 18、19、20、21、22、28；原始结果保留在报告中。
全体历史保存值为 34/78（43.59%），宏平均 55.10%；新增题的历史保存值为 18/39，
其中 20 个 false→true、1 个 false→unknown。这是针对错例选取的回归集，不是总体 JEV 准确率。

本次扩充不是生产优化；不能把首次 15 题的 69.23% 与现在 30 题的 73.08% 当作优化收益，
题目分布不同且均只有 1 trial。独立运行可用 `--trials 5` 检查稳定性。

本次两份报告位于：
`result/jev_slot_eval/expansion_20261023_205741/{current_report,historical_report}.json`。
调查材料和代码指纹也保存在该目录；回归集运行本身不依赖该目录。
