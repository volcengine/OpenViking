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
标签绑定到固定输入中的 `case_name`、`action_id` 和 `slot_name`，不把不同 action 混为一项。
GT 不进入模型输入，不作为外部判分追加进 Session，也不回写真实记忆。

当前有 **17 道完整真实 Session 题、19 个已标注目标 action**：
`negative` 14 个、`positive` 4 个、`unscored` 1 个。
共 601 条原始消息、148 个注入 action；其余 129 个未标注，不参与指标，
**未标注不等于未评分**。标签按约定贡献口径核对 Session 后标注，没有复制旧模型评分。

| 原始实验 | Session 位置 | 已标注 action | 标签 |
|---|---|---|---|
| `run_airline_20261020_235457` | E3 / TRAIN10 / trials 2、6、7 | `remind_cancel_rebook` | `negative`，3 题 |
| `run_airline_20261020_235457` | E4 / TRAIN10 / trials 0、4 | `remind_cancel_rebook` | `negative`，2 题 |
| `run_airline_20261020_235457` | E5 / TRAIN10 / trials 1、3、4、5 | `remind_cancel_rebook` | `negative`，4 题 |
| `run_airline_20261020_235457` | E3 / TRAIN15 / trial 2 | `remind_cancel_rebook` | `negative`，1 题 |
| `run_airline_20261020_235457` | E4 / TRAIN15 / trials 0、1、7 | `remind_cancel_rebook` | `negative`，3 题 |
| `run_airline_20261021_130106` | E4 / TRAIN15 / trial 6 | `pending_refund_remind` | `negative`，1 题 |
| `run_airline_20261021_155803` | E1 / TRAIN18 / trials 2、3 | `remind_free_baggage`、`remind_uniform_cabin` | `positive`，2 题共 4 标签 |
| `run_airline_20261021_155803` | E1 / TRAIN22 / trial 0 | `remind_passenger_number_limit` | `unscored`，1 题 |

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

每题跑 5 次，共 85 个评测任务、95 次标签检查（仍是 17 个真实 Session、19 个独立 GT）：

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
