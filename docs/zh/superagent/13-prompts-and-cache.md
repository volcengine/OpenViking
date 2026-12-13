---
description: "解析 OpenViking SuperAgent 的五层 Prompt 架构、SOUL.md 与 Worker 策略拆分，以及基于 221 个任务回放定位前缀缓存失效、将跨 Runtime 缓存命中率恢复到 97%–99% 的工程实践。"
---

# Prompt 分层与前缀缓存

> **对应版本**：本文基于 OpenViking SuperAgent `v0.5.8-final-preview`（`superagent/`）的实现编写。

常驻工作群的全局 Router 会话和长程 Worker 的单次请求上下文通常在 5 万到 40 万 token 之间。大模型服务商的 **Prompt Prefix Cache（前缀缓存）** 按请求开头逐字节匹配：与前一次请求完全相同的前缀按低得多的缓存读取价计费；一旦靠前位置改动任意一个字节，该位置之后的全部历史上下文都会失效并按全价重算。

因此，常驻群聊的 token 成本主要由两件事决定：通过门控减少无效唤醒，以及在每一次有效调用中尽可能保持高前缀缓存命中率。本文介绍 SuperAgent 的五层 Prompt 分层设计，以及在真实流量中定位和修复两类缓存失效事故的过程。

![五层 Prompt 分层架构与前缀缓存命中率对比：左上为 Router 五层固定组装顺序与 policyHash，右上为不加载 SOUL 的 Worker 固定策略和放在消息尾部的动态内容；下方对比修复前因目录路径折入首条 system 消息导致 52k 仅命中 2k，以及修复后恢复到 97%–99% 的缓存前缀带](/superagent/10-prompt-layers-and-cache.zh.svg)

## 五层 Prompt：固定规则和动态信息分开 {#five-layer-prompt}

早期的系统提示词将安全规则、协议说明与人设混在两块大文本中，实际运行暴露出两个问题：一是调整人设语气时容易误改权限或信息边界；二是后台 Worker 也加载了面向群聊的“回复精简”人设，导致调查复杂故障后主动删减证据、行号和风险说明，交付给 Router 的报告不完整。

重构后，`conversation-policy.mjs` 将 Router 的系统提示词按固定顺序拆为五层：

| 层级 | 来源模板 | 职责与优先级 |
| --- | --- | --- |
| **L1 · Facts** | `agent/facts.md` | 客观输入语法与认证元数据定义（`owner=1`、`chat_type=p2p\|group\|doc_comment`、`external=true`、`event=` 等） |
| **L2 · Boundaries** | `agent/boundaries.md`、`policy-priority.md`、动态生成的 Shell 范围规则 | **最高优先级**：身份授权、信息边界、群聊插话限制、禁止扫描家目录和安装目录。下层配置只能收紧，不能放宽 |
| **L3 · Mechanisms** | `agent/mechanisms.md`、`events.md`、`openviking.md`、各 Connector 协议、收件箱与 Worker 调度协议 | 投递生命周期（`decision_id` / `covers` / `stay_silent`）、记忆检索流程、会议纪要与邮件格式 |
| **L4 · Concepts** | `agent/concepts.md` | 自然语言表达到工具动作的映射（如“提醒我”“私下告诉我”“别说话”），只做翻译、不授予权限 |
| **L5 · SOUL** | OpenViking 中的 `viking://~/SOUL.md` | **唯一允许用户编辑的普通 Markdown 文件**，仅包含“身份与目的”和“默认行为”，系统动态选用比正文内任意反引号更长的围栏将其包裹后拼在末尾 |

### 怎么保证改配置、换任务不破坏缓存 {#decoupling-for-cache}

1. **`policyHash` 校验原生会话复用**：Core 对组装后的完整策略文本、工作区路径和策略版本号计算 `SHA-256` 得到 `policyHash`。只要模板与 `SOUL.md` 未变化，守护进程重启后直接 resume 原生会话并保留完整前缀缓存；当主人更新 `SOUL.md` 并执行 `/new` 时，`policyHash` 变化，系统开启新会话以应用新规则。
2. **Worker 不加载 `SOUL.md`**：Worker 通过 `assembleWorkerPolicy()` 组装独立的固定策略，只包含 `agent/worker.md`、从共享规则里按 `<!-- worker -->` 标记筛出的安全边界，以及当前 Runtime 的 Shell 限制。Worker 不加载 `SOUL.md`，只输出中立、完整的事实与产物；最终对外表达统一由 Router 结合 `SOUL.md` 呈现，使不同后台引擎对外保持一致口吻。
3. **高频变化的数据全部移出 System Prompt**：
   - 每条消息动态加载的偏好 `[daemon preferences]`、群上下文 `[daemon context]` 和附近任务 `[daemon tasks]` 全部附加在**当轮最新用户消息的尾部**，不修改系统提示词；
   - 群聊门控 `listen.json` 在 Core 代码层热加载，调整任意群的档位或关键词不会改动 System Prompt；
   - `create_timer`、`cancel_timer`、`openviking_write`、`listen_set` 的主人权限校验在 `ActionService` 代码中强制执行，无需在提示词中反复堆叠规则。

## 缓存失效排查一：221 个任务回放与 `cwd` 变更 {#case-study-221}

Router 前缀稳定后，后台 Worker 在连续多轮任务中出现了缓存命中率骤降的现象。我们回放了一周真实线上流量里的 **221 个任务（包含 398 条后续追问）**，对比了不同任务复用策略的影响：

1. **过松的复用**：早期倾向于将同一话题下的后续消息都路由回旧任务，398 条追问中有 **307 条**重开了已结束任务，其中约 1/5 实为独立新需求，导致单一任务会话持续膨胀。
2. **过严的禁止重开**：改用“任务一旦结束即锁死、后续一律新建任务并 fork 父会话”后，以一个真实 PR 的 12 轮评审、修改与 CI 排查流程回放，产生了 **10 个串联任务**、**17 次重复仓库克隆**；为得到最终 265 KB 的会话，中间共复制出 **1.7 MB** 会话文件。更重要的是，尽管子任务完整 fork 了父任务历史，首轮 **52,000 token** 输入中只有 **2,048 token** 命中缓存，命中率不到 4%。

### 根因定位 {#case-study-221-root-cause}

逐字节比对请求报文发现，差异出现在首条 system 消息里：**新任务的工作目录路径从 `.../tasks/t42` 变成了 `.../tasks/t43`**。

在 Pi 等 Runtime 中，系统提示词末尾默认附带当前工作目录 `cwd`。任务 `t43` fork `t42` 并在新目录启动时，CLI 将目录变更记录为一条 system 更新；对于不支持对话中途插入 system 消息的模型接口（如标准 `openai-completions`），Runtime 会把该更新折叠回对话的第 0 条 system 消息。仅这两个字符的变化，就使位于其后的整套系统策略、工具声明和约 45,000 token 复制历史全部失效重算。

### 修复方案与跨 Runtime 实测 {#case-study-221-fix}

修复从任务建模和协议两层同时入手：

1. **按是否同一交付物区分续轮与新建任务（Task Rounds 与 `follows`）**：围绕同一交付物（同一个 PR 或同一篇文档）的迭代在原任务中开启 Round N+1，直接复用目录、仓库和原生会话，将 17 次克隆降为 1 次；仅当产出新交付物时新建任务并通过 `follows` fork（会话大小限制在 4 MB 以内）。
2. **将 `cwd` 从系统提示词移至消息尾部**：在 `pi-mcp-extension.mjs` 的 `before_agent_start` 钩子中，将所有 Worker 系统提示词中的目录占位覆写为固定常量：

```javascript
export const WORKER_CWD =
  'the task directory your brief names ("Your directory: …"); your shell and file tools start there';
```

每个任务真实的物理目录（如 `Your directory: /workspace/tasks/t43`）改由本轮追加的 Brief 在消息尾部传入，Shell 与文件工具进程照常启动在真实目录中。

修改后，通过守护进程执行器在四个主流 Worker Runtime 上实测（将 `follows` 任务 fork 到新目录后观测首轮模型调用的缓存命中率）：

| Runtime | `follows` 跨目录 Fork 首轮缓存命中率 | 同任务续轮（Resume / 新 Round） | 原因 |
| --- | --- | --- | --- |
| **Pi** | **97%** | **99%+** | `WORKER_CWD` 保持第 0 条 system 消息逐字节一致，父历史前缀完整命中 |
| **TRAE CLI** | **98%** | **99%+** | 复用 exec fork 线程文件，首轮直接继承父前缀缓存 |
| **Claude Code** | **复制历史全段命中** | **99%+** | 目录变更追加在复制历史之后，不破坏前方前缀 |
| **Codex** | **仅命中固定前缀（约 12k token）** | **99%** | 服务端按线程 ID 生成 `prompt_cache_key`，`exec fork` 会分配新线程 ID；但同一任务内通过 Task Rounds 续跑原线程，命中率保持 **99%** |

实测结果也印证了 Task Rounds 的必要性：即使在按线程 ID 隔离缓存键的 Codex 上，同一交付物复用原任务开启新轮次仍能维持 99% 的前缀缓存命中率。

## 缓存失效排查二：中断轮次与悬空 Tool Call {#case-study-dangling}

另一类导致缓存大面积失效的场景来自中途被打断的轮次。

早期版本中，若轮次执行到一半因守护进程重启或异常超时被中断，下一次唤醒仍尝试 `resume` 原生会话。当上一轮恰好在模型发出 `tool_use` 之后、写入 `tool_result` 之前中断时，部分 CLI 在下次 resume 时为满足 API 协议会自动修补该悬空调用，从而改写历史消息数组。

历史消息中部一旦被改写，从修补点之后的整段上下文缓存就会失效。在一次真实异常中，单个会话因此连续触发了 **17 次前缀重写**，额外消耗了 **890 万 cache-write token**。

修复策略是严格区分正常结束与异常中断：**任何中途被停止、异常断线或未完整写入的原生会话，一律标记为不可 resume。** 下一次收到输入时直接丢弃残缺的本地会话，启动全新原生会话并从 OpenViking 读取完整的 48k 原始对话重建，避免带着损坏历史反复触发全量重写。

## 小模型判官的前缀排序 {#judge-cache}

同样的前缀稳定性原则也应用于 `smart` 档小模型判官。早期组装判官输入的 `<profile>` 时，随群聊变化的字段混杂在固定身份字段中间，抽测显示约四成请求的 `cached_tokens` 为 0。

调整后（`listen-judge.mjs` 的 `judgeMaterial()`），输入严格按变化频率从低到高排列：

1. **全实例不变前缀**：判官规则、防注入条款、`agent_name`、`aliases`、`owner`、`role`（`SOUL.md` 首段）。
2. **低频变化字段**：`open_tasks`、当前群名与 `focus`。
3. **每批必变尾部**：`<context>`（前 10 行）与 `<messages>`（本批待判消息）。

按稳定性排序后，1.3k–1.5k token 规模的判官输入在连续群聊流量下同样能复用前缀缓存。

## 成本控制的整体结构 {#cost-levers}

综合前文各项设计，常驻群聊的成本控制由三部分协同完成：

1. **前置门控削减无效唤醒**：低交互大群设 `mention` 零 token 旁听，核心业务群设 `smart`（System One 判官 F1 = 93），过滤掉约 88% 原本需要高上下文推理才决定沉默的轮次。
2. **保持有效调用的高前缀缓存命中**：五层 Prompt 固定系统前缀，偏好、上下文、任务提示与真实目录全部尾置，`listen.json` 热加载不碰提示词，`WORKER_CWD` 消除跨目录分叉的缓存失效，异常中断会话直接从 OpenViking 重建。
3. **复用执行状态与异构模型分层**：同一交付物通过 Task Rounds 复用会话与目录；同时通过 `/runtime` 将高频轻量的前台 Router 配置为响应快、单价低的模型，将耗时编码任务交给后台 Worker 或按任务指定独立模型执行。

至此，SuperAgent“设计与实现”系列的六篇文档全部介绍完毕。部署与运行方式见 [安装与配置](./02-install.md)；如需查看实时的决策账本、门控统计与 OpenViking 记忆命中情况，可在启动后访问本机控制台 `http://127.0.0.1:3737`（见 [运维](./07-operations.md#console)）。
