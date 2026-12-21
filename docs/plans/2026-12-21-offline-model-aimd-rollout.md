# 离线模型场景 AIMD 接入方案

> 执行时使用 superpowers:executing-plans，按批次验证后推进。

**Goal:** 将可等待恢复的后台模型工作接入现有 AIMD 队列，减少并发 429 和各业务重复退避。

**Architecture:** 复用账号 VLM/Embedding provider 和现有模型资源队列，在明确的后台业务入口开启 `model_admission_scope()`。共享批次显式携带准入标记，执行时重新绑定；业务错误处理和 Task 结算继续由原调用方负责。

**Tech Stack:** Python、ContextVar、asyncio、OfflineModelQueue、pytest。

## 1. 基线与目标

核对基线为 `origin/main@59bc9f698`，核对时间 2026-12-21。

- 主线已覆盖 Semantic 队列和带 `delivery` 的 Embedding 消费；VLM/Embedding provider 根据 `offline_model_calls` 决定是否使用队列。
- SessionCommit 消费端尚未开启准入；独立 memory compile 和训练内部模型组件也没有主动开启。
- 已有 [PR #9523](https://github.com/volcengine/OpenViking/pull/9523)，查询时为 OPEN，分支 `feat/session-memory-model-aimd`、HEAD `8bc087e74`。它补 SessionCommit、记忆批次标记传播和恢复耗尽后的外层重试终止。
- “当前增长周期满载后才增长”的修复已在 `.worktrees/model-aimd-utilization` 完成，分支 `fix/model-aimd-utilization`，查询时尚未提交或推送。相关 37 项测试和独立审查通过。

两项现有改动需要整理后独立合入；新接入不重新实现 AIMD，也不同时调整下降比例、冷却常量、RPM/TPM 或 job deadline。

## 2. 接入范围

| 场景 | 本方案处理 | 接入边界 |
| --- | --- | --- |
| 排队的 SessionCommit | 第一批 | `SessionCommitProcessor._process_bound()` 调用 `resume_queued_commit()` 的范围 |
| 同次 commit 的 WM、长期记忆、经验/轨迹模型提取 | 随第一批覆盖 | 继承 SessionCommit 上下文；不逐个函数重复开启 |
| StreamingMemoryUpdater 批次合并 | 第一批 | request 携带标记，`_process_batch()` 执行时恢复 |
| memory compile / consolidation | 第二批 | 后台 `_run()` 中执行 `_consolidate()` 的范围 |
| 独立经验提取、轨迹提取、policy 优化 | 第三批 | 三个内部模型处理阶段，各自开启准入 |
| Semantic / Embedding 队列 | 保留已有接入 | 回归验证，不重复增加 scope |
| 独立 rollout / eval 的被测模型或远端服务调用 | 本轮不主动接入 | 不包住整个 training pipeline |
| 独立在线 search、前台压缩、Skill 隐私预处理、资源 parse 入口 | 本轮不主动接入 | 等待预算和用户可见行为另行设计 |

“离线”在这里代表允许等待恢复的业务执行阶段。后台线程、Task 名称或 `wait=true` 不是自动接入条件。

## 3. 统一调用与错误语义

调用路径为：后台业务入口 → `model_admission_scope()` → 账号模型代理 → 按有效模型路由身份取得共享队列 → 准入与 AIMD → 原模型调用。

### 准入与作用域

- 使用 #9523 已有的 `model_admission_scope()`；它只设置 `offline_model_calls`，退出、异常或取消时恢复原值。
- 不使用 `offline_model_scope()` 包裹记忆/训练入口。该 wrapper 还设置 `raise_semantic_model_errors`，应继续服务于现有资源语义处理路径。
- 不在 `get_vlm()` 或所有 `get_completion_async()` 上默认开启，避免在线请求继承离线等待策略。
- 同一 provider 注册表、相同有效模型路由共享队列；不同凭据/路由沿用现有身份隔离。这里是进程内模型资源控制，不宣称是跨副本的配额控制，也不覆盖未开启 scope 的在线流量。
- 通过账号 provider 获取的标准模型代理才能实际进入队列。显式注入的自定义 VLM 可能直接调用外部接口；本轮不为它另建队列，不把测试 fake 的 scope=True 当作实际准入的证明。
- 后台提取中使用 search 等工具时，上下文内的模型依赖也会继承标记。验证退出后的独立在线请求仍为 False。
- 排除独立入口不代表在后台任务内部按业务类型强行关闭准入：SessionCommit 内的 skill merge、隐私处理，以及注入 evaluator 若使用标准账号模型代理，同样继承标记；直接远端 HTTP 或自定义 raw VLM 不受此标记控制。

### 失败、取消与等待

- 429 使用现有缩窗、冷却和队列重试。非限流错误、存储错误和取消继续走原有路径。
- `ModelRecoveryExhausted` 必须阻止通用外层模型重试重新执行已耗尽的逻辑调用；复用 #9523 的 `_retry_limit()` 处理。
- 不把“接入 AIMD”等同于“Task 必须成功”。空摘要降级、严格失败、Task 标记和 checkpoint 仍由各业务现有规则决定。
- 接入会延长受限时的等待。客户端 commit 等待超时与后台 Task 生命周期分开，保留现有 API 合同。
- 现有耗尽依据资源级成功状态，并非单 job 的绝对期限；其他 job 持续成功时，个别 job 仍可能长时间重试。本方案不承诺固定完成时限。若验收暴露该问题，单列 job deadline 修复，不能用扩大外层重试掩盖。

## 4. 第一批：SessionCommit 和记忆批次

直接整理并验证 #9523，不另写一套接入。

**代码文件：**

- `openviking/utils/model_aimd.py`：准入 context manager 与现有资源 wrapper 的分离。
- `openviking/utils/model_retry.py`：耗尽错误终止外层重试。
- `openviking/storage/queuefs/session_commit_processor.py`：在 `resume_queued_commit()` 外开启准入。
- `openviking/session/compressor_v3.py`：构造 `MemoryUpdateRequest` 时记录当前准入状态。
- `openviking/session/memory/streaming_memory_updater.py`：request、clone 和批次执行传播标记。

**共享批次规则：** `offline_models: bool = False` 为内部字段。只要当前实际批次包含离线 request，使用 `model_admission_scope(any(...))` 执行整个模型合并；合并是一笔逻辑调用，统一准入。仅前台 request 的批次保持 False，即便定时器从早先的离线任务继承了 True。clone 保留字段，不依赖共享 timer 的 ContextVar。

**步骤与验收：**

1. 重新核对 PR 与最新 main，保留新主线的 Task/恢复合同；先运行已有相关回归作为基线。
2. 验证 SessionCommit 内的 WM、记忆提取和经验提取进入标准模型队列，返回后 scope 恢复。
3. 验证 timer flush、混合批次、clone 后标记仍正确；模型抛错和取消后不污染下一批。
4. 验证耗尽后外层不会重新执行整个提取步骤；非 429 重试继续有效。
5. 独立审查，作为一个 PR 合入。满载增长修复单独交付，可先行合入并对 #9523 做回归。

**现有测试：** `tests/storage/test_session_commit_processor_identity.py`、`tests/session/memory/test_streaming_memory_updater.py`、`tests/unit/test_model_retry.py`。

## 5. 第二批：Memory compile

**代码文件：** `openviking/service/compile/memory.py`。

在后台 `_run()` 中，保留已有 Task 身份绑定，只包裹 `_consolidate()`：

```python
with model_admission_scope():
    result = await self._consolidate(
        target=target,
        memory_type=memory_type,
        peer_id=peer_id,
        instruction=instruction,
        ctx=ctx,
    )
```

该 scope 覆盖整理过程的多轮 ExtractLoop 及同上下文模型依赖。`create()` 的任务创建/返回、后台收尾和原有错误结算不变。模型获取优先使用现有账号 resolver；无 resolver 的 standalone raw VLM 路径不自动获得 AIMD，测试和文档必须说明此边界。

**步骤与验收：**

1. 在 `tests/session/memory/test_consolidation_compile.py` 增加后台整理 scope、取消/异常恢复，以及标准 provider 实际准入用例，先验证新用例在旧代码上失败。
2. 添加最小 scope，跑相关 compile 目标与依赖测试。
3. 同模型并发执行 SessionCommit 和 compile，确认复用队列、受限时继续调度、Task 归属正确。
4. 运行独立审查后单独提交 PR。

## 6. 第三批：独立训练内部模型组件

当前 `batch_runner.py` 用 `SessionCommitPolicyTrainer` 把训练委托给服务端 commit；rollout 由远端 executor 执行。因此第一批已保护它在服务端的提取模型调用；客户端远端 rollout 的流量仍按原机制运行。

独立组件的覆盖需要再补以下阶段：

| 代码位置 | 建议范围 | 验证重点 |
| --- | --- | --- |
| `gradient_estimator.py::ExperienceGradientEstimator._run_extract_loop()` | 当前经验模型提取及相关准备 | 多个 trajectory 并发时使用共享窗口 |
| `trajectory_analyzer.py::TrajectoryRolloutAnalyzer._run_trajectory_extract_phase()` | 本阶段的模型提取及相关准备 | 原严格/非严格失败合同保持 |
| `policy_optimizer.py::PatchMergePolicyOptimizer._run_merge_extract_loop()` | 当前 policy 模型合并及相关准备 | 从共享 trainer timer 进入时也主动设置 scope |

在这些明确的内部模型阶段主动开启 scope，不在整个 `TrainingEngine` 或 pipeline 上开启。这能覆盖独立批次/定时器的执行，也不会把 rollout、远端评测、任意用户插件一并纳入。已在 SessionCommit scope 内时，嵌套开启安全退出并恢复原值。

**步骤与验收：**

1. 在 `tests/session/train/test_gradient_estimator_component.py`、`tests/session/train/test_trajectory_analyzer_component.py` 补准入及退出恢复；policy optimizer 的同类用例放入现有实际覆盖它的测试模块，若没有则创建 `tests/session/train/test_policy_optimizer_aimd.py`。
2. 用标准账号 provider 做一次实际队列测试；自定义注入模型继续兼容，不声称它被限流。
3. 验证 StreamingPolicyTrainer timer 调用优化组件能进入准入，退出后后续 rollout 的状态不变。
4. 检查 policy lock 内等待模型的现有时序。AIMD 会增加等待时间，需要验证取消、锁释放和并发 Task 进展；本轮不重写 policy 事务协议。
5. 相关训练回归通过后独立审查，提交第三个 PR。

## 7. 验证和观察

按实际变更分批运行，先红后绿；不重复运行无关全仓测试。

```bash
# 第一批
.venv/bin/python -m pytest -q -o addopts='' \
  tests/unit/test_model_retry.py \
  tests/storage/test_session_commit_processor_identity.py \
  tests/session/memory/test_streaming_memory_updater.py

# 第二批
.venv/bin/python -m pytest -q -o addopts='' \
  tests/session/memory/test_consolidation_compile.py \
  tests/session/memory/test_compile_target_scope.py \
  tests/session/memory/test_compile_message_dependencies.py

# 第三批
.venv/bin/python -m pytest -q -o addopts='' \
  tests/session/train/test_gradient_estimator_component.py \
  tests/session/train/test_trajectory_analyzer_component.py
```

每批还需要运行对应新增队列用例、Ruff、格式检查、`git diff --check`。独立 worktree 可复用根目录虚拟环境，但必须将 PYTHONPATH 指向 worktree，避免测到旧代码。

真实模型验证使用同一模型/凭据分别运行：多 session、session + compile、训练提取批次。记录成功完成数、429 比例、任务完成时间、重试次数和取消后的资源计数。不预先写“吞吐提升多少”，以同负载对照为准。

沿用 `openviking_model_aimd_window` 和现有 `model_job` / `model_request` 日志，Task 类型用于区分业务。记忆、compile、训练都使用 VLM 时，`model_type` 仍是 `vlm`，不新增业务标签或日志框架。

## 8. 合入与后续边界

交付顺序为：满载增长修复 → #9523 → memory compile → 独立训练组件。每个 PR 可单独审查和回滚，后两批依赖 #9523 的准入 helper 与错误重试合同。

本轮不新增公共配置、SDK 参数或全局限流服务。单 job 恢复期限、jitter、Retry-After、RPM/TPM 调速和多副本协调分别评估；在线模型与前置解析若要接入，先定义可等待时长及超时行为。

## 9. 源码依据

- [VLM provider 准入](../../openviking/config/vlm.py)、[Embedding provider 准入](../../openviking/config/embedding.py)。
- [SessionCommit 消费](../../openviking/storage/queuefs/session_commit_processor.py)、[记忆批次](../../openviking/session/memory/streaming_memory_updater.py)。
- [Memory compile](../../openviking/service/compile/memory.py)。
- [经验提取](../../openviking/session/train/components/gradient_estimator.py)、[轨迹提取](../../openviking/session/train/components/trajectory_analyzer.py)、[policy 优化](../../openviking/session/train/components/policy_optimizer.py)。
- [批量 runner](../../openviking/session/train/batch_runner.py)、[训练 pipeline](../../openviking/session/train/pipeline.py)。

## 10. 实施记录（2026-12-21）

- 集成工作区：`.worktrees/offline-model-aimd`；分支：`feat/offline-model-aimd`；基线：`59bc9f698`。原有 session 与满载增长工作区保持不变。
- 已整合 #9523 的 SessionCommit/批次准入、恢复耗尽终止外层重试，以及满载增长修复；已补 memory compile 和三个独立训练内部模型阶段。
- 新增跨模块准入验证集中在 `tests/unit/test_offline_model_admission.py`，使用真实 `AccountVLMProvider` 和 `OfflineModelQueue`，只替换模型响应与不相关的存储/提取边界。覆盖成功、错误、取消、嵌套上下文、跨账号同资源共享窗口、429 重试同一 job、在线请求不继承准入。
- 记忆批次回归覆盖共享 timer 的相反继承状态、clone、混合批次及错误/取消恢复；原有测试收集已做 AST 对照，没有丢失原用例。
- 扩大回归结果为 `451 passed, 15 failed`；15 项失败在未修改的根工作区基线 `99d79b4c8` 上全部复现，相关训练源码与集成基线相同。失败为缺少 `tau2`、旧 fixture 的 RequestContext 不完整，以及既有 Skill `.abstract.md` 预期；未修改这些无关代码或 fixture。
- 对照结果：`/tmp/offline-aimd-baseline-training.xml` 与 `/tmp/offline-aimd-integrated-training.xml` 的失败用例集合完全相同。显式 deselect 这 15 项后复跑：`451 passed, 15 deselected`。
- 测试环境使用根虚拟环境，`PYTHONPATH=.:/Users/bytedance/github_openviking/OpenViking/openviking/lib`，后一个路径只用于复用已有 `ragfs_python` 原生产物。
- 14 个改动 Python 文件 Ruff check、format check 与 `git diff --check` 通过。独立审查结论 APPROVE；已修正审查发现的测试追加位置问题。
- 额外临时探针通过：非严格 gradient/trajectory 的耗尽降级和取消传播；使用真实 PolicySet/engine 控制流、内存锁后端模拟 policy 锁内 429 恢复期间取消，确认模型清理、锁释放以及下一任务可继续。
- 未执行真实供应商压测或跨副本负载验证；未提交、推送或合并分支。后续可按上文依赖关系拆分交付。
