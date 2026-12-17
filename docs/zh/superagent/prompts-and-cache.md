---
description: 解析 OpenViking SuperAgent 的五层 Prompt 架构、Worker 策略拆分，以及基于 221 任务回放将跨 Runtime 前缀缓存命中率恢复至 97%–99% 的实践。
---

# Prompt 分层与前缀缓存

常驻 Router 与长程 Worker 的单轮上下文通常在 5 万–40 万 token，前缀缓存按字节匹配——靠前改动一个字节即导致后续历史全价重算。SuperAgent 通过五层固定 Prompt 与动态内容尾置维持 **97%–99%** 的前缀缓存命中率。

![五层 Prompt 分层架构与前缀缓存命中率对比](/superagent/10-prompt-layers-and-cache.zh.svg)

## 五层 Prompt：固定规则和动态信息分开 {#five-layer-prompt}

`conversation-policy.mjs` 将 Router 系统提示词按固定顺序拆为五层，避免改人设误伤安全边界：

| 层级 | 来源 | 职责与优先级 |
| --- | --- | --- |
| **L1 · Facts** | `agent/facts.md` | 输入语法与认证元数据定义（`owner=1`、`chat_type`、`event=` 等） |
| **L2 · Boundaries** | `agent/boundaries.md`、`policy-priority.md`、Shell 规则 | **最高优先级**：身份授权、信息边界、群聊插话与路径限制（下层只能收紧） |
| **L3 · Mechanisms** | `mechanisms.md`、`events.md`、`openviking.md`、调度协议 | 投递账本（`decision_id`/`covers`/`stay_silent`）、检索与 Worker 协议 |
| **L4 · Concepts** | `agent/concepts.md` | 自然语言到工具动作的映射（不授予权限） |
| **L5 · SOUL** | `viking://~/SOUL.md` | **唯一用户可编辑层**，动态围栏包裹置末 |

### 怎么保证改配置、换任务不破坏缓存 {#decoupling-for-cache}

- **`policyHash` 校验**：按完整策略与版本计算 `SHA-256`；未变时重启直接 resume 原生会话保缓存，改 `SOUL.md` 后执行 `/new` 生效。
- **Worker 不加载 `SOUL.md`**：Worker 只加载固定边界与工作规则，专注输出完整事实与证据，对外语气统一由 Router 呈现。
- **动态内容全尾置**：`[daemon preferences]`、`[daemon context]`、`[daemon tasks]` 全部附在当轮用户消息尾部；`listen.json` 与 owner 鉴权在 Core 代码执行，不碰 System Prompt。

## 缓存失效排查一：221 个任务回放与 `cwd` 变更 {#case-study-221}

221 个线上任务（398 条追问）回放暴露出两个极端：同话题硬合并导致 ~1/5 新需求误入旧任务；彻底禁止重开则让单个 PR 的 12 轮评审分裂出 10 个任务、17 次仓库克隆，且跨目录 fork 首轮 **52,000 token 仅命中 2,048 token（< 4%）**。

### 根因定位 {#case-study-221-root-cause}

Pi 等 Runtime 默认把 `cwd`（`.../tasks/t42` → `.../tasks/t43`）写入第 0 条 system 消息。仅两字符变化即让其后整套策略、工具声明和 45k 复制历史全部缓存失效。

### 修复方案与跨 Runtime 实测 {#case-study-221-fix}

1. **Task Rounds**：同一交付物续跑原任务（17 次克隆降为 1 次），仅新交付物通过 `follows` fork（会话 ≤ 4 MB）。
2. **`cwd` 尾置**：在 `before_agent_start` 钩子将 Worker System Prompt 中的目录占位固定为常量 `WORKER_CWD`，真实目录改为随本轮 Brief 放在消息尾部。

跨目录 Fork 与同任务续轮实测命中率：

| Runtime | `follows` 跨目录 Fork 首轮 | 同任务续轮（Task Rounds） | 说明 |
| --- | --- | --- | --- |
| **Pi** | **97%** | **99%+** | 第 0 条 system 消息逐字节一致 |
| **TRAE CLI** | **98%** | **99%+** | 复用 exec fork 线程文件直接继承前缀 |
| **Claude Code** | **复制历史全段命中** | **99%+** | 目录变更追加在复制历史之后 |
| **Codex** | **固定前缀（~12k）** | **99%** | 服务端按线程 ID 生成缓存键，同任务续轮维持 99% |

## 缓存失效排查二：中断轮次与悬空 Tool Call {#case-study-dangling}

若进程在 `tool_use` 后、`tool_result` 前中断，部分 CLI 下次 resume 会自动修补悬空调用从而改写历史中部，曾导致单会话连续 **17 次前缀重写**（多消耗 **890 万 cache-write token**）。修复方式：**任何异常中断或未完整写入的原生会话一律禁止 resume**，直接丢弃并从 OpenViking 读 48k 原文重建。

## 小模型判官的前缀排序 {#judge-cache}

`smart` 档判官同样按变化频率从低到高排序，消除约 40% 的零缓存命中：
1. **不变前缀**：判官规则、防注入条款、`agent_name`、`aliases`、`owner`、`role`；
2. **低频字段**：`open_tasks`、群名、`focus`；
3. **每批必变尾部**：`<context>`（前 10 行）与 `<messages>`。

## 成本控制的整体结构 {#cost-levers}

1. **前置门控砍无效唤醒**：`mention` 零 token 旁听 + `smart` 判官（F1 = 93）过滤约 88% 沉默轮次。
2. **最大化前缀缓存**：五层固定系统提示词 + 动态信息与 `cwd` 尾置 + 异常会话从 OpenViking 重建。
3. **复用状态与模型分层**：Task Rounds 复用目录与会话，Router 用轻量快模型、后台 Worker 按任务选强模型。运行监控见本机控制台 `http://127.0.0.1:3737`（[运维](./operations.md#console)）。
