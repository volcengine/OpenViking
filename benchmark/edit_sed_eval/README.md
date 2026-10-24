# edit / sed 定向编辑评测集

## 评测什么

当前 **20 题，来自 20 个不同 trace 的真实 Tau2 失败编辑流程**：10 题来自 Edit 修复记录，10 题来自 sed 失败后的修复记录；覆盖 2026-10-23 至 2026-10-24 的 5 次本地训练运行。这里的“真实”是实际发生的 Tau2 模拟实验调用，不是线上真人数据。

每题保留完整原始 Experience 正文，把该次后续通过校验的候选修改标成明确的定向文本目标。**同一题分别用当前 Python SDK 的 edit、sed、overwrite 方法评测**：共享 SDK parser、PatchOp/Pi 补丁引擎、PythonSed 及 experiences.content 内容门禁，不重跑 rollout、session.commit 或经验学习，也不连接真实记忆存储。

这是从真实 badcase 整理出的组件评测，**不是原始完整学习请求的逐字重放**。题目明确给出要替换/插入的原始行范围和新文本，目的是把“选什么经验、改成什么建议”与“能否正确生成并应用编辑”分开。历史模型输入/失败程序/错误仍保留在来源快照中供审计，不放入当前模型请求。

## GT 与计分

- GT 是冻结的完整目标正文；由捕获的 before 与后续通过校验的 after 构成。请求中的行范围与新文本可确定性重建 GT。
- 不要求模型生成唯一补丁。解析/执行成功、完整候选通过字段内容门禁，且最终正文与 GT **逐字符一致**才算正确。额外改动、漏改、无操作都不通过。
- 行号为 1-based、含首尾；`end_line=start_line-1` 表示在该行之前插入，最后物理行之后表示 EOF 追加。行号不是正文，所有范围都指向同一份 original_text。
- 不判断新增建议的业务正确性或是否能提高 Tau2 分数。历史正文可能包含错误业务规则；它们在此只是待编辑的数据，**不能把参考目标写回真实记忆**。
- 不覆盖检索、跨请求并发写入、全套 provider 级身份/业务门禁或完整 ExtractLoop 的修复策略。
- 真实模型输出失败后不自动 repair、重试语义输出或切换编辑方法；供应商客户端原有网络重试仍由其配置负责。

### 必须区分原生编辑与 overwrite

默认的 `--mode both` 保留生产 edit/sed 模式中允许 `content.overwrite()` 的能力，但单独统计 `methods`、`native_editor_correct` 与 `overwrite_correct`。不能把依赖整段重写的成功率称为“原生 sed 正确率”。

当前严格 sed 评测契约允许一次调用提交替换脚本；单命令可带正整数行地址（如 `7s@old@new@`），多命令必须以真实换行分隔并使用互不重复的正整数原始行地址。仍拒绝地址范围、分号串接、文件读写和执行标志；所有命令在同一候选中验证，保留大小限制、超时和过期读取保护。

**三方法 baseline 使用 `--mode all --strict-method`**：各组只展示对应方法的文档，edit/sed 组禁止整段重写，不会在失败后换方法。`--mode overwrite` 始终严格要求 overwrite。三组按题号和 trial 轮换提交，共享并发额度；同题原文和修改要求完全相同，GT 不进入模型输入。

离线参考解中，edit 模式 20 题使用 edit；sed 模式 7 题使用原生 sed、13 题使用已允许的 overwrite。初始构建时，其中 5 条直接 sed 参考写法触发当时的扩张大小保护，另外 8 条插入/多位置修改未提供简单原生参考写法。**这不证明不存在其他合法 sed 解，也不是模型成绩。** `references.native_sed_probe` 保留直接参考的情况；评测程序不会拿参考 overwrite 替换模型的失败输出。

## 文件

- `cases.jsonl`：题号、类别、输入/来源快照哈希、GT 哈希与来源定位。
- `inputs/*.json`：完整 `original_text` 和标注的 `changes`；只有这些题目字段进入当前模型请求。
- `snapshots/*.json`：历史 trace/span、原始失败、格式化模型输入、通过校验的 after、冻结参考程序。含 GT，仅供评测器/审计使用。
- `tests/eval_edit_sed.py`：独立入口；默认两种模式、40 并发、每题1次。调用模型时固定 `thinking=False`，不修改 ov.conf；edit/sed 输出上限默认沿用模型配置，overwrite 默认单次调用使用 32,768；可通过命令行显式覆盖，不写回配置。
- `tests/benchmark/test_edit_sed_eval.py`：完整性、参考程序、模式限制、无隐式修复、范围与计分测试。

部分历史模型输入的 Trajectory 反馈本来就有 `...[truncated]...`，按原日志保留，不补写；本评测使用的目标记忆 before/after 保持完整并校验哈希。旧运行目录可能被 Tau2 清理器轮转，001–010 的 epoch 无法从保留的事件中恢复，明确记为 null；通过已保存的 run 时间区间与实际 Trajectory 标识交叉关联，不猜 epoch。数据集使用自身快照，不依赖原运行目录或 Jaeger 继续存在。

## 运行

只验证题库，无模型调用：

```bash
.venv/bin/python -m tests.eval_edit_sed --dry-run
```

执行冻结参考程序，仅在内存中验证，无模型/真实记忆读写：

```bash
.venv/bin/python -m tests.eval_edit_sed --reference --mode both \
  --output result/edit_sed_eval/reference/report.json
```

用当前配置的 VLM 比较两种生产协议模式（允许显式 overwrite）：

```bash
.venv/bin/python -m tests.eval_edit_sed \
  --config "$HOME/.openviking/ov.conf" \
  --mode both --concurrency 40 --trials 5 \
  --output result/edit_sed_eval/model_run/report.json
```

严格比较三种编辑方法（20 题 × 5 trials × 3 组，共 300 次）：

```bash
.venv/bin/python -m tests.eval_edit_sed \
  --config "$HOME/.openviking/ov.conf" \
  --mode all --strict-method --concurrency 40 --trials 5 \
  --output result/edit_sed_eval/strict_baseline/report.json
```

overwrite 默认显式使用 32,768 输出额度，edit/sed 未显式配置时采用服务端默认，并不代表无限输出；`finish_reason=length` 单列为截断失败，不进行续写。平均模型耗时包含失败请求、不含并发队列等待，不能用整轮耗时除以请求数替代。

可用 `--mode edit` / `--mode sed` / `--mode overwrite` 分开跑，或 `--case-id edit_sed_001` 只跑指定题；重复使用 `--case-id` 可选择多题。输出文件已存在时拒绝覆盖。返回码 0 表示全部题通过，1 表示至少一题失败；失败仍保存完整报告，不提前中断其余题目。

报告保留模型请求、原始输出（包括截断响应）、实际编辑方法、最终正文和失败阶段。耗时显式记录排队、构造请求、模型调用与单题处理时间；整轮计时从调度开始，包含结果写入，不含模块导入和初始化。`evaluation_mode=reference` 的结果不是模型分数。

## 题目索引

| 题号 | 历史模式 | 来源运行 | epoch | 原始失败类型 |
|---|---|---|---:|---|
| 1 | edit | 20261023_010701 | 未恢复 | DAG 变量重复 |
| 2 | edit | 20261023_010701 | 未恢复 | 原文匹配失败 |
| 3 | edit | 20261023_010701 | 未恢复 | DAG 变量重复 |
| 4 | edit | 20261023_010701 | 未恢复 | 原文匹配失败 |
| 5 | edit | 20261023_010701 | 未恢复 | 原文匹配失败 |
| 6 | edit | 20261023_010701 | 未恢复 | 原文匹配失败 |
| 7 | edit | 20261023_010701 | 未恢复 | 原文匹配失败 |
| 8 | edit | 20261023_010701 | 未恢复 | DAG 变量重复 |
| 9 | edit | 20261023_010701 | 未恢复 | 原文匹配失败 |
| 10 | edit | 20261023_010701 | 未恢复 | 原文匹配失败 |
| 11 | sed | 20261024_123433 | 1 | sed 参数格式 |
| 12 | sed | 20261024_141644 | 1 | sed 脚本含真实换行 |
| 13 | sed | 20261023_224248 | 2 | sed 脚本含真实换行、sed 标志/多命令 |
| 14 | sed | 20261024_141644 | 1 | sed 脚本含真实换行 |
| 15 | sed | 20261023_153828 | 4 | SDK/脚本语法 |
| 16 | sed | 20261024_141644 | 0 | sed 参数格式 |
| 17 | sed | 20261024_141644 | 1 | sed 脚本含真实换行、SDK/脚本语法 |
| 18 | sed | 20261024_123433 | 0 | SDK/脚本语法 |
| 19 | sed | 20261023_224248 | 3 | sed 脚本含真实换行 |
| 20 | sed | 20261023_224248 | 2 | sed 参数格式、SDK/脚本语法 |

## 冻结原则

这批题首次构建时只做了模型外的参考程序校验，没有用新模型成绩筛题或调 GT。后续发现新 badcase 可追加；修改已有原文、目标、GT 必须先确认并更新来源/哈希，不能为提高分数改答案。
