# edit / sed 定向编辑评测集

## 评测什么

当前 **20 题，来自 20 个不同 trace 的真实 Tau2 失败编辑流程**：10 题来自 Edit 修复记录，10 题来自 sed 失败后的修复记录；覆盖 2026-10-23 至 2026-10-24 的 5 次本地训练运行。这里的“真实”是实际发生的 Tau2 模拟实验调用，不是线上真人数据。

每题保留完整原始 Experience 正文，把该次后续通过校验的候选修改标成明确的定向文本目标。**同一题通过当前生产请求边界评测编辑能力**：复用 ExtractLoop 的单次模型调用/绑定索引/响应解析、实际 Experience schema、原文展示、PatchOp/Pi 补丁引擎、PythonSed 及 experiences.content 内容门禁。不重跑 rollout、session.commit 或完整经验学习，不连接真实记忆存储。

这是从真实 badcase 整理出的组件评测，**不是原始完整学习请求的逐字重放**。题目明确给出要替换/插入的原始行范围和新文本，目的是把“选什么经验、改成什么建议”与“能否正确生成并应用编辑”分开。历史模型输入/失败程序/错误仍保留在来源快照中供审计，不放入当前模型请求。

## GT 与计分

- GT 是冻结的完整目标正文；由捕获的 before 与后续通过校验的 after 构成。请求中的行范围与新文本可确定性重建 GT。
- 不要求模型生成唯一补丁。解析/执行成功、完整候选通过字段内容门禁，且最终正文与 GT **逐字符一致**才算正确。额外改动、漏改、无操作都不通过。
- 行号为 1-based、含首尾；`end_line=start_line-1` 表示在该行之前插入，最后物理行之后表示 EOF 追加。行号不是正文，所有范围都指向同一份 original_text。
- 不判断新增建议的业务正确性或是否能提高 Tau2 分数。历史正文可能包含错误业务规则；它们在此只是待编辑的数据，**不能把参考目标写回真实记忆**。
- 不覆盖检索、跨请求并发写入、全套 provider 级身份/业务门禁或完整 ExtractLoop 的修复策略。
- 真实模型输出失败后不自动 repair、重试语义输出或切换编辑方法；供应商客户端原有网络重试仍由其配置负责。

### 以生产能力为主评测，单方法仅作诊断

不指定 `--mode` 时读取 `memory.python_edit_mode`，默认仅开放 overwrite；显式 edit/sed 配置仍可用。
`--mode both` 对比两种显式编辑器配置：
edit＋drop＋overwrite 与 sed＋overwrite。模型可像生产一样选择方法，不强制只用 sed/edit；
分别统计 `methods`、`native_editor_correct` 与 `overwrite_correct`，不能把整段重写的成功称为“原生 sed 正确率”。

- 系统消息由生产 `render_system_message()` 组成，不裁剪 SDK/schema，不计算测试专用偏移或换行提示。
- 原文使用生产 `_existing_experience_message()` / `render_source_index()`：每行仅显示物理行号和原文，不显示字符区间或换行标签。LF/CRLF 与末尾是否换行集中说明；混合换行额外列出 CRLF 行号。行号只是展示信息，不写入正文。
- 绑定索引由 `ExtractLoop._call_llm()` 在最后一条 user 消息追加。Python 已有 Experience 的预取同时提供 `src`、`starts` 与 `ends`，来源于一次真实读取及其只读投影；JSON/缺失对象不提供这些程序变量。
- 正式模型运行从配置加载完整 Experience schema（含自定义模板）及 links 开关；参考运行用仓库内置 schema。
- 输出上限统一调用生产 resolver：CLI 覆盖 > VLM 的 `max_tokens` > 32,768，不再为 overwrite 单设默认。
- Thinking 默认采用 `memory.trajectory_experience_thinking`；`--no-thinking` / `--thinking` 只覆盖本轮，不改 ov.conf。
- 原始响应直接交生产处理、只解析一次。保留 `finish_reason`，不另设测试专用截断/格式判定或补全。

报告中 `profile=production_capabilities` 表示上述生产能力配置，`method_diagnostic` 表示人为收窄方法。
两者都标记 `coverage=directed_edit_single_request`：给定修改目标的单次编辑评测，**不是完整线上学习请求重放，也不覆盖完整 retry/repair 链路**。
保留历史 C80 成绩用于追溯，不以恢复其测试专用提示和高分为目标。

当前严格 sed 评测契约允许一次调用提交替换脚本；单命令可带正整数行地址（如 `7s@old@new@`），多命令必须以真实换行分隔并使用互不重复的正整数原始行地址。仍拒绝地址范围、分号串接、文件读写和执行标志；所有命令在同一候选中验证，保留大小限制、超时和过期读取保护。

**三方法诊断使用 `--mode all --strict-method`**：各组只展示对应方法的文档，edit/sed 组禁止整段重写，不会在失败后换方法。`--mode overwrite` 始终严格要求 overwrite。三组按题号和 trial 轮换提交，共享并发额度；同题原文和修改要求完全相同，GT 不进入模型输入。

离线参考解中，edit 模式 20 题使用 edit；sed 模式 7 题使用原生 sed、13 题使用已允许的 overwrite。初始构建时，其中 5 条直接 sed 参考写法触发当时的扩张大小保护，另外 8 条插入/多位置修改未提供简单原生参考写法。**这不证明不存在其他合法 sed 解，也不是模型成绩。** `references.native_sed_probe` 保留直接参考的情况；评测程序不会拿参考 overwrite 替换模型的失败输出。

## 已确认的生产原文索引方案（P13）

下面使用当前短名 `src` / `starts` / `ends`；历史 P13 报告保存的是改名前的 `original_content` / `original_line_starts` / `original_line_ends`。运行时仅提供短名，不提供旧名别名；索引语义不变。

辅助信息全部由生产公共层根据**同一份原文**生成，不读取题号、修改要求或 GT：

- `src`：未经展示前缀修改的原文字符串。
- `starts` / `ends`：直接用 1-based 行号取得行首/行尾的 Python 字符索引，不让模型换算下标；不是 UTF-8 字节索引。
- 当前展示仅保留行号与原文，换行信息集中说明；保留 CRLF、Unicode 和无末尾 LF，不制造虚拟末行。历史 P13 报告仍保留当时的逐行字符区间和换行标签。
- 替换 `a..b` 行：`src[:starts[a]] + replacement + src[ends[b]:]`。
- 在 `a` 行前插入：两边都使用 `starts[a]`。多段修改从同一原文取片段；新文本首尾换行独立保留。
- 评测的冻结读取走生产 `add_tool_call_pair_to_messages` → `render_prefetch_messages`，包含真实 JSON 序列化/解析，不直接注入私有 Python 对象。

公共 SDK 提示要求每个局部变量只赋值一次、只返回一个最终 Python 程序；overwrite 复用已绑定原文，删掉鼓励重新抄写原文的旧说明和示例。未新增 SDK 语法、放宽解析/门禁、自动修补模型输出或修改题库。原文只展示一次，索引绑定不重复展示整份原文。

固定 Lite `doubao-seed-2-1-lite-260915`、temperature=0、Thinking=False、40 并发、每题5次、各组100个样本：

| 版本 / 独立运行 | edit＋overwrite | sed＋overwrite |
|---|---:|---:|
| 本轮当前工作区对照 CONTROL10 | 71% | 92% |
| P11，第1次 | 99% | 97% |
| P11，独立复测 | 99% | 98% |
| P13，第1次 | 99% | 100% |
| 同版本，独立复测 | 99% | 100% |

**所选 sed＋overwrite 配置已在同版本两次完整运行达到 ≥99%。成功输出实际使用 overwrite＋原文切片，不是原生 sed 达到该分数。** 两次每轮200个样本，均使用真实模型请求/原始响应，不补跑拼分。

两次 34 个记录文件的源码签名、模型配置、200个对应请求及参数一致；400条模型输出已通过原生执行器重放核验，41个数据资产未变。673项核心回归通过。源码快照只记录相关实现文件，不是整份仓库：未列入原始 manifest 的公共 `line_numbers.py` 另存补充快照，并核对它与已提交的 P09 完全一致。

保留记录：`result/edit_sed_eval/production_optimization_20261026/P13_unambiguous_source_and_insert/decision.json` 和 `final_verification.json`。
首轮：`run_20261026_024848`；复测：`run_20261026_025007`。
当前实验代码提交：`2ff18abdd7f087deeebc73224e3e4121a4e5e336`；P11 基础提交：`625c6d72b`。共享工作区还有前置未提交集成，单个 SHA 不代表完整实测版本；以各轮 `source_snapshot/`、补充快照、`metadata.json` 和原始请求/响应为证据。原 ov.conf 未修改。

历史 P09 为77/90与67/87；CONTROL10包含其他任务之后的 schema/示例改动，所以本轮提升以71/92为对照，不把其他任务的收益计入本次。P10为91/95与87/92，未确认超过对照而回滚；P12为99/98，没有超过P11而回滚。保留 P11 和本次经过完整复测确认的增量。

历史 C80 的93/99/100使用 Code-preview、评测专用辅助/精简提示与单方法限制，不能直接与当前配置组对比。**当前结果仍只是冻结20题的定向编辑组件评测，不是Tau2端到端准确率，也未证明未见任务泛化或完整学习/repair链路的收益。**

## 短名与 overwrite-only 验证（2026-10-26）

将原文绑定缩短为 `src` / `starts` / `ends` 后，使用 `--mode overwrite --strict-method --no-thinking --trials 5 --concurrency 40` 运行完整20题。模型为 `doubao-seed-2-1-lite-260915`；100次全部使用 overwrite，最终正文逐字符匹配 GT，正确率 **100/100**。请求仅开放 overwrite，无 sed/edit/drop 方法文档，无语义重试或真实记忆写入，原 ov.conf 未修改。

报告：`result/edit_sed_eval/overwrite_short_20261026_9ae4Oq/report.json`；相关实测源码在同目录 `source_snapshot/`。这是一次冻结题库评测，不证明未见任务泛化；题库仍无纯删除请求，删除及 LF/CRLF/无末尾换行边界由新增单元测试覆盖。

## 简化原文展示复测（2026-10-26）

去掉逐行字符区间和换行标签，改为行号加原文，并集中说明换行格式和末尾是否换行。相同模型、20题各5次、40并发、Thinking=False、overwrite-only，结果 **96/100**，上轮完整行元数据展示为100/100。100条均使用overwrite；同题模型请求除原文展示消息外，其余消息及调用参数相同。

4次失败：001题两次多出一个换行；012题一次漏掉原有关系行，另一次把局部片段作为完整正文提交，被DAG内容门禁拒绝。没有修复重试或补跑拼分。原文展示消息平均从25,138.1字符减到22,757.5字符；单轮结果不足以保证简化无损，当前实现按用户要求保留简化展示。

报告：`result/edit_sed_eval/compact_source_20261026_GfOi9N/report.json`；同目录保存编辑前副本与实测源码。559项相关回归通过，包含字符保真、CRLF/混合换行、空文和EOF边界验证。

## 压缩拼接提示复测（2026-10-26）

保留简化行展示，用三个固定切片配方替换原有长说明，强调提交完整字段、逐字保留完整替换文本、不额外添加换行。相同模型和参数运行100次overwrite-only，结果 **98/100**，前轮为96/100；无语义重试或补跑拼分。剩余失败：014题一次自行将切片边界减1导致DAG语法错误；003题一次输出解释和多个代码块，未通过格式校验。

全部实际请求除原文消息中的这段说明外与前轮一致。用本地 `cl100k_base` 与 `o200k_base` 两种编码器比较，每次输入都少41 token；含失败输出的整轮输入加输出估算分别减少790和800 token。评测已支持保存响应的标量usage，但当前纯文本调用未透传usage，本轮该字段为空；这些差额是离线估算，不能冒充Doubao实际计费token。

报告与token对照：`result/edit_sed_eval/compact_splice_prompt_20261026_TOfr3Y/report.json`、`token_budget.json`；同目录保留改前和实测源码。560项相关回归通过；单轮提升不证明未见任务泛化或稳定恢复到100%。

## 持续优化终验（G14，2026-10-26）

保留 `src` / `starts` / `ends` 以及仅行号加正文的简化展示，没有恢复逐行字符区间或换行标签。编辑说明移到原文之后；真实预取完成后的绑定索引在 overwrite 可用且完整 source 绑定存在时，给出完整的 `experience.content.overwrite(src[:starts[a]] + X + src[ends[b]:])` / `sdk.commit()` 示例，并明确 X 替换全部选中文本，不添加旧注释或额外换行。没有改动解析执行、内容门禁或评分。

同一最终 G14 版本、同一 Lite 模型、Thinking=False、40并发、20题各5次：

| 独立运行 | 精确匹配 GT | 实际方法 |
|---|---:|---|
| G14 首轮 | 100/100 | overwrite 100次 |
| G14 独立复测 | 100/100 | overwrite 100次 |

最终审计核对两轮全部请求与参数、源码/配置指纹、冻结题库，并用生产执行器重放全部200条原始输出，均精确匹配 GT。每次输入按 `cl100k_base` / `o200k_base` 估算比98%基线分别少1/2 token；这不是供应商计费token。570项相关回归及格式/lint检查通过。未更改 ov.conf，未提交代码，也未写入真实记忆。

所有探索结果保留在 `result/edit_sed_eval/overwrite_goal_20261026_tdKLKA/`；G03和G04曾首轮100、复测98，没有被当作最终成功。最终证据为 `G14/report.json`、`G14/repeat/report.json`、`G14/completion_audit.json` 及对应 `manifest.json`、`token_budget.json`。这是固定20题的组件验证，不是完整学习链路或未见任务的100%保证。

## 整行改写补充题（line_rewrite，2026-10-30）

`line_rewrite_cases.jsonl` 是独立的补充题库，不并入上面冻结的 20 题，也不改变 G14 成绩口径。
7 题都来自 `run_airline_20261028_221454` 的经验学习 trace（Jaeger `openviking-streaming-policy-trainer.flush`）：
模型用 `src[:starts[a]] + X + src[ends[b]:]` 整行替换，但 X 结尾没带换行，而 `ends[b]` 在换行之后，
新语句和下一行拼成一行，DAG 校验报 `invalid syntax`。其中 001、003、007（epoch 1/3/5）首轮和修复轮都失败、整轮学习失败；
002、004～006 首轮失败，同一请求的修复轮补上换行后通过（004、005 的修复结果与本题 GT 逐字符一致）。

与 20 题的区别：

- 变更写成 `{"start_line", "end_line", "new_lines"}`。`new_lines` 是模型当时自己写的新行文本，按行拆开、不含换行符；
  请求只说明这些是替换该范围的完整新行，**不给出带结尾换行的 replacement_text**，换行要模型自己处理。
- GT 保持原文行结构：最后一个新行沿用被替换末行的原换行（LF/CRLF；无末尾换行的末行保持无换行）；
  `end_line=start_line-1` 在该行前插入整行；在无末尾换行的最后一行之后追加时，新行前补一个换行。
- `snapshots/` 保存 trace/span、失败输出、原始模型输入和参考程序。测试会用生产执行器重放首个失败输出：加入下文的门禁兼容修复后，它应恢复为 GT。
- 同样只评单次请求，不覆盖修复轮；也不考察“该改哪一行”，行号由题目给定。

当前生产配置基线（2026-10-30，Lite、Thinking=False、overwrite-only、每题5次、8并发）：**0/35**。
35 次全部使用 overwrite，全部因与真实实验同一行的 `invalid syntax` 被内容门禁拒绝，复现稳定。
报告：`result/edit_sed_eval/line_rewrite_baseline_20261030/report.json`（同目录保存构建脚本）。

### 修复方案对比（2026-10-30，同上参数）

| 方案 | line_rewrite 7题 | 冻结 20 题 |
|---|---:|---:|
| 对照（当前代码） | 0/35 | 99/100 |
| A：`ends[b]` 改到换行之前 + 改 Editing 说明 | 26/35 | 74/100 |
| B：绑定索引改为要求 X 带结尾换行 | 28/35 | 92/100 |
| B2：说明 `src[ends[b]:]` 从下一行开始、已有换行不再加 | 27/35 | 94/100 |
| **C：DAG 门禁兼容修复 + 语法报错附出错行** | **35/35** | **99/100** |
| C 独立复测 | 35/35 | 99/100 |

只改首轮提示或 `ends` 语义会互相拉扯：line_rewrite 的错误是少换行，冻结 20 题的错误是多换行（给定的替换文本已带 `\n`，模型再补一个）。
C 不改首轮请求：`normalize_dag_source` 在整份内容语法错误时，只在报错行、由 tokenizer 确认的 `)` 紧接标识符处补上该行原有风格的换行，
修复后整份内容仍须完整编译，否则原样报错，并在报错里附出错行文本供修复轮定位。生产写入的就是门禁返回值，
评测因此按门禁修复后的正文计分（仅保留门禁会去掉的首尾空白）。冻结 20 题 C 两轮的 1 次失败（020、001 各一次）与对照的 1 次（001）同属模型偶发。

报告：`result/edit_sed_eval/line_rewrite_fix_20261030/{control,A_ends_before_newline,B_hint,B2_hint,C_gate_repair,C_gate_repair/repeat}/`。

```bash
.venv/bin/python -m tests.eval_edit_sed --dataset benchmark/edit_sed_eval/line_rewrite_cases.jsonl --dry-run
.venv/bin/python -m tests.eval_edit_sed --dataset benchmark/edit_sed_eval/line_rewrite_cases.jsonl \
  --config ~/.openviking/ov.conf --trials 5 --output <report.json>
```

## 文件

- `cases.jsonl`：题号、类别、输入/来源快照哈希、GT 哈希与来源定位。
- `line_rewrite_cases.jsonl`：整行改写补充题（见上节），格式与 `cases.jsonl` 相同。
- `inputs/*.json`：完整 `original_text` 和标注的 `changes`；只有这些题目字段进入当前模型请求。
- `snapshots/*.json`：历史 trace/span、原始失败、格式化模型输入、通过校验的 after、冻结参考程序。含 GT，仅供评测器/审计使用。
- `tests/eval_edit_sed.py`：独立入口；默认读取生产编辑模式、40 并发、每题1次。模型参数和 schema 沿用生产配置；CLI 覆盖只对本轮生效。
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

主评测：沿用当前生产模型、编辑模式、Thinking 和输出预算（每题5次）：

```bash
.venv/bin/python -m tests.eval_edit_sed \
  --config "$HOME/.openviking/ov.conf" \
  --concurrency 40 --trials 5 \
  --output result/edit_sed_eval/production_run/report.json
```

如需按之前约定关闭 Thinking，显式加 `--no-thinking`，报告会记录此偏离。

对比两种生产协议模式（允许显式 overwrite）：

```bash
.venv/bin/python -m tests.eval_edit_sed \
  --config "$HOME/.openviking/ov.conf" \
  --mode both --concurrency 40 --trials 5 \
  --output result/edit_sed_eval/model_run/report.json
```

单方法诊断，不作为生产配置主分数（20 题 × 5 trials × 3 组，共 300 次）：

```bash
.venv/bin/python -m tests.eval_edit_sed \
  --config "$HOME/.openviking/ov.conf" \
  --mode all --strict-method --concurrency 40 --trials 5 \
  --output result/edit_sed_eval/strict_baseline/report.json
```

所有方法使用生产解析出的输出额度。`finish_reason=length` 原样记录；是否可接受由生产解析和候选校验决定，不额外改变线上语义，也不续写。平均模型耗时包含失败请求、不含并发队列等待，不能用整轮耗时除以请求数替代。

可用 `--mode edit` / `--mode sed` / `--mode overwrite` 分开跑，或 `--case-id edit_sed_001` 只跑指定题；重复使用 `--case-id` 可选择多题。输出文件已存在时拒绝覆盖。返回码 0 表示全部题通过，1 表示至少一题失败；失败仍保存完整报告，不提前中断其余题目。

报告保留实际发给模型的 messages、请求参数、原始输出（包括截断响应）、实际编辑方法、最终正文和失败阶段。耗时显式记录排队、构造请求、模型调用与单题处理时间；整轮计时从调度开始，包含结果写入，不含模块导入和初始化。`evaluation_mode=reference` 的结果不是模型分数。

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
