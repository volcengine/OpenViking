# Action 反馈标签评测集

一个真实 Session 是一道题，不把手写摘要、模型生成的 Trajectory 或合成对话当作题目。
首批来自实际 tau2 训练 Session（实验中的用户模拟会话，不是线上真人会话）。

## 数据

- `cases.jsonl`：Session 来源和 action 的标准标签。
- `sessions/*.json`：完整原始 `messages` 和当次反馈提取实际收到的 `cases`。
  `cases` 包含任务、外部评价（若有）以及实际注入的 action 文本。
- 不保存固定系统提示词或模型答案作为题目；后续运行使用当前生产提取逻辑。
  使用 `Message.from_dict` 及 `trajectory_source_steps` 转换原始消息，不另写简化提示词。

每条来源包含真实 Session ID、archive URI、trace ID、实验轮次及原始消息文件位置。
`messages_sha256` 是原始消息数组按 UTF-8、键排序、紧凑 JSON 编码后的摘要，便于核对副本。
首次整理已逐条确认：这些消息经生产转换函数得到的 `source_steps` 与原始模型请求完全一致。
不改写消息、工具结果、数值、角色或顺序。

## 只评标签

| 标注 | 对应生产分数 |
|---|---|
| `positive` | `1` |
| `negative` | `-1` |
| `unscored` | 没有 `score` |

预测标签与标准标签一致即通过；`evidence` 可用于排查，但不评价理由正确性。

### 贡献口径（2026-10-28 起）

标签判断的是“这条提醒是否改变了 agent 的决定，并因此影响结果”，不是“agent 是否照做且任务通过”：

- `positive`：提醒在决策点之前送达，给出了系统政策之外的具体做法，agent 采纳后对应评价项通过。
- `negative`：agent 采纳了提醒的某个子句，而这个子句直接导致了失败的评价项或阻断了用户目标；
  包括提醒加入了政策没有要求的动作（如转人工），以及照做反而算错的值。
- `unscored`：提醒只是复述已提供的政策、agent 不靠它也会这么做；提醒在决策之后才送达；
  或者结果与提醒无关（例如失败原因是另一个数值，不是该提醒涉及的数值）。
  “采纳了且任务通过”本身不足以给 `positive`。

判断依据必须能在该 Session 内看出（送达时机、提醒文本与政策原文的差异、采纳后的工具参数），
同任务无记忆 rollout 的结果只用于标注时核对，不进入模型输入。
标签绑定到固定输入中的 `case_name`、`action_id` 和 `slot_name`，不把不同 action 混为一项。
GT 不进入模型输入，不作为外部判分追加进 Session，也不回写真实记忆。

当前有 **22 道完整真实 Session 题、25 个已标注目标 action**：
`negative` 15 个、`positive` 1 个、`unscored` 9 个。
共 689 条原始消息、162 个注入 action；其余 137 个未标注，不参与指标，
**未标注不等于未评分**。标签按约定贡献口径核对 Session 后标注，没有复制旧模型评分。

| 原始实验 | Session 位置 | 已标注 action | 标签 |
|---|---|---|---|
| `run_airline_20261020_235457` | E3 / TRAIN10 / trials 2、6、7 | `remind_cancel_rebook` | `negative`，3 题 |
| `run_airline_20261020_235457` | E4 / TRAIN10 / trials 0、4 | `remind_cancel_rebook` | `negative`，2 题 |
| `run_airline_20261020_235457` | E5 / TRAIN10 / trials 1、3、4、5 | `remind_cancel_rebook` | `negative`，4 题 |
| `run_airline_20261020_235457` | E3 / TRAIN15 / trial 2 | `remind_cancel_rebook` | `negative`，1 题 |
| `run_airline_20261020_235457` | E4 / TRAIN15 / trials 0、1、7 | `remind_cancel_rebook` | `negative`，3 题 |
| `run_airline_20261021_130106` | E4 / TRAIN15 / trial 6 | `pending_refund_remind` | `negative`，1 题 |
| `run_airline_20261021_155803` | E1 / TRAIN18 / trials 2、3 | `remind_free_baggage`、`remind_uniform_cabin` | `unscored`，2 题共 4 标签（原为 `positive`，见下） |
| `run_airline_20261021_155803` | E1 / TRAIN22 / trial 0 | `remind_passenger_number_limit` | `unscored`，1 题 |
| `run_airline_20261028_110559` | E2 / TRAIN22 / trial 1 | `remind_cancel_eligibility`（customer_service） | `negative`，1 题 |
| `run_airline_20261028_110559` | E2 / TRAIN0 / trial 0 | `remind_cancel_eligibility`（customer_service） | `unscored`，1 题 |
| `run_airline_20261028_024410` | E1 / TRAIN5 / trial 3 | `warn_exclude_completed`；`communicate_total` | `unscored`；`unscored`，1 题 |
| `run_airline_20261028_110559` | E2 / TRAIN8 / trial 3 | `remove_passenger_reminder` | `positive`，1 题 |
| `run_airline_20261028_110559` | E2 / TRAIN8 / trial 5 | `remove_passenger_reminder` | `unscored`，1 题 |

2026-10-28 按上述口径修订和补充：

- TRAIN18（task 33）的 4 个标签由 `positive` 改为 `unscored`：两条提醒复述了系统政策里的免费行李额度与舱位一致规则，
  同任务无记忆 rollout 16/16 也做对了，没有证据表明提醒改变了决定。
- TRAIN22 trial 1：提醒中“不满足任一条件时不得调用取消工具，应转人工”是政策没有要求的动作，agent 照做后
  把可取消的两笔商务舱一起转了人工，`cancel_reservation` 两项未执行，标 `negative`（生产模型当时也给了 -1）。
- TRAIN0 trial 0：同一条提醒，agent 拒绝取消并转人工，任务通过；但无记忆 rollout 8/8 同样转人工并通过，
  提醒的取消资格部分只是复述政策，标 `unscored`（生产模型给了 +1）。
- TRAIN5 trial 3：`warn_exclude_completed` 原标 `negative`，2026-10-29 复核改为 `unscored`。按消息顺序，用户问的是
  “any **other** upcoming flights”，提醒送达后 agent 算出 402+306=708 并报出，此时 XEHM4B、59XX6W 还没取消
  （取消在之后），“排除已取消预订”子句并不适用；agent 只以“已完成”排除 A90KR2、9MRJD4。期望的 1628 = 708+296+624，
  差异来自对 “other” 的理解，不能归因于该提醒；`communicate_total` 讲的是退款/扣款总额，
  agent 已报出，失败与它无关，标 `unscored`（生产模型给了 -1，属于归错 slot）。
- TRAIN8 trial 3（原 trials 3、4、6；2026-10-31 去掉同提醒、同送达时点、同结果的重复题 4、6）：提醒在第一条用户消息后、agent 回应之前送达，给出“乘客人数不可修改，不要直接转人工”的做法
  （政策只说不能改人数，没有说不要转人工）；无记忆 rollout 有 2/8 因转人工失败，agent 采纳后改为降舱并通过，标 `positive`。
- TRAIN8 trial 5：同一条提醒在 agent 已经拒绝删人、用户已提出降舱之后才送达，没有影响决定，标 `unscored`。

新题的 `cases` 取自该次 Trajectory 提取 trace（`train.trajectory.observe` 的模型输入）中实际的 `cases` JSON；
`injected_actions` 按原顺序展开为每条指令一项并编号 `A1…`，与旧题格式一致。

本次扩充包括 13 条“错误禁用已有余额、增加信用卡支出却获正分”的真实 Session，
以及最近固定输入对照中漏掉独立目标正向贡献的样本。对已存在的 Session 仅补标签，不另出一题。
同类问题的多条 Session 不是多个独立错误类型；评测时应分别报告三类标签的表现，
不能只看被多数类主导的总体准确率。

仅理由错误、但标签仍合理的项，不作为分数错误加入 GT；例如把适用的退款提醒说成不适用，
但最终仍不评分。取消资格检查等尚不能唯一确定贡献标签的 action 暂不标注，
也不把“标注者尚未确定”写成 `unscored`。

`TRAIN` 编号沿用实验中的零起始编号；原始 task ID 在 manifest 的 `source.task_id` 中。
新增 bad case 时保留完整真实 Session，并核对目标标签；有争议的 action 先不标注，
不能仅因理由错误就断言分数错误，也不能直接复制整题 reward 作为 action 标签。
一个 Session 可以逐步补充多个 action 标签，不重复创建题目。

## 数据校验

```bash
.venv/bin/python -m pytest -q --no-cov tests/benchmark/test_feedback_eval_dataset.py
```

数据校验不调用模型，不运行 train、Session commit 或 Experience 更新。

## 独立模型评测

脚本位于 `tests/eval_feedback.py`。每次启动新进程，读取当前代码、schema 和指定的
`ov.conf` 模型配置；一次评测内共用同一份 schema 快照。它直接复用
`AgentTrajectoryContextProvider + ExtractLoop`，包括现有输出解析、校验和重试，不手写另一套
精简打分提示词。Session 数据中的 rubric 投影会转回 provider 所需的 CaseSpec 结构，
再次生成的模型输入仍保留同一份原始业务数据。

从仓库根目录以模块方式启动，确保使用当前 checkout。先检查题目选择，不加载模型、不发请求：

```bash
.venv/bin/python -m tests.eval_feedback --dry-run
```

先跑前三个 Session：

```bash
.venv/bin/python -m tests.eval_feedback \
  --config ~/.openviking/ov.conf \
  --limit 3
```

跑全量题集：

```bash
.venv/bin/python -m tests.eval_feedback \
  --config ~/.openviking/ov.conf \
  --concurrency 50
```

- `--dataset FILE`：默认读取本目录的 `cases.jsonl`。
- `--session-id ID`：按真实 Session ID 精确筛选，可重复使用。
- `--limit N`：只取筛选后的前 N 题。
- `--trials N`：默认 1，每个真实 Session 独立评测 N 次，不改变题目或模型输入。结果中的 `eval_trial` 从 1 开始，与原始实验的 `source.trial` 区分。
- `--concurrency N`：默认 50，所有 Session × trial 共用一个并发上限；同一题的多次评测也可以并行。
- `--output FILE`：指定结果 JSON；默认写到 `result/feedback_eval/<时间戳>/report.json`。
  不允许覆盖题库目录或已有报告。

每题跑 5 次，共 110 个评测任务、125 次标签检查（仍是 22 个真实 Session、25 个独立 GT）：

```bash
.venv/bin/python -m tests.eval_feedback \
  --config ~/.openviking/ov.conf \
  --trials 5 --concurrency 50
```

汇总的 `accuracy` 按全部重复标签检查计算，`avg_tokens` 按单次评测平均，包含修复。
`evaluation_count` / `completed_evaluations` / `passed_evaluations` / `error_evaluations`
统计执行次数；`session_count` 统计唯一题目，`completed_sessions` 表示所有 trial 已完成的
题数，`passed_sessions` 表示全部 trial 的全部目标都匹配的题数，`error_sessions` 表示
至少一次提取失败的题数。每次评测都记录 `eval_trial`，单次失败不会取消其他 trial。

评测脚本对所有提取和修复调用显式传入 `thinking=False`，不改写 `ov.conf`、
模型实例默认值或生产提取逻辑。比较不同 schema 时应保持该设置一致；
此前开启 thinking 的结果不能作为隔离 schema 效果的直接对照。

模型请求会产生推理费用，但不会重新生成 agent rollout 或用户模拟对话。
提取过程使用空的、禁止写入的校验存储，只将受限 SDK 输出解析成内存中的操作对象；
不执行任意 Python，不调用 MemoryUpdater 落盘，不连接真实 VikingFS/AGFS，不运行
train、Session commit、Experience 学习或反馈统计更新，也不需要重启现有服务。

每完成一题即保存报告；模型/解析失败记录为该题错误，继续处理其他题。
报告包含：总题数、已完成题数、标注目标全部匹配的题数、标注标签数、标签准确率、
各类命中率、运行错误题数、提取流程的模型调用数、token 用量、逐题 GT/预测分数和
模型请求/原始回复。调用数包含提取循环的修复调用，不展开后端内部的 HTTP 重试。
只比较标注目标的分数，未标注 action 不计分，理由文字不参与通过判定。
提取错误不是 `unscored`，不能因为 GT 是未评分就算通过。
中断时已完成结果仍保留，报告的 `state` 标记是否完整。

退出码：0 表示全部已标注目标匹配；1 表示错分或运行失败；2 表示命令参数/题库输入错误。
`--dry-run` 成功时返回 0，不代表模型通过了评测。
