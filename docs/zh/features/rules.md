---
description: 将必须遵守的义务与禁止项编译为 Rule，按具体任务召回适用 Scenario，并由 Agent 对照原文证据完成合规核验。
status: beta
---

# 规则（Beta）

::: warning Beta 提示
规则功能目前处于 Beta 阶段，接口、参数与使用流程在后续版本中可能发生不兼容调整。升级前请先查阅版本说明，并在测试环境验证现有接入。
:::

**Rule（规则）** 用于保存 Agent 在特定条件下必须遵守的持久强约束（义务、禁止项与硬边界）。OpenViking 将规范材料编译为按 **Scenario（场景）** 分组的独立规则，再按当前任务召回适用规则，供 Agent 在行动或回答前对照证据核验。

当前 Beta 面向**显式编译与按需召回**：普通会话提交不会自动编译 Rule，也不会在每条用户消息中强制注入规则。

编译规则时，调用 `POST /api/v1/compile`，将 `to` 设为 `viking://~/memories/rules`，不传 `skill`。检索适用规则时，调用 `POST /api/v1/rules/search`。

完整 HTTP/SDK 参数与错误码见[规则 API](../reference/api/rules.md)；编译器与清理周期配置见[服务端配置](../reference/config/server.md)。

## 与其他上下文类型的区别

| 类型 | 回答的问题 | 示例 |
| --- | --- | --- |
| Resource（资源） | 有哪些原始资料可查阅？ | 协议原文、代码仓库、技术规范 |
| Memory（记忆） | 已知哪些事实、偏好和经验？ | 用户偏好简洁回答、项目采用框架 X |
| Skill（技能） | 如何完成这类任务？ | 代码审查步骤、简报生成模板 |
| Rule（规则） | 在什么条件下必须做什么或禁止做什么？ | 声明开源的仓库必须提供可定位的许可证文本 |

Rule 的优先级高于普通 Memory。把协议或规范作为 Resource 导入只保存了原文，提取其中的强约束仍需显式编译。偏好、普通建议和单次任务应留在 Memory 中——Compiler 不得把原文的“建议”升级为“必须”，也不得弱化“必须”“禁止”。

## 组织方式、流程与生命周期

每条 Rule 保存一个可独立维护的完整约束（`content`、`applies_when`、`exception`、来源与原文证据、`atomic_id`、`revision` 与 `status`）。空 `applies_when` 表示除明确 `exception` 外均适用。Rule 按实际适用情境归入 **Scenario**（并非来源文档标题），存储在用户空间下：

```text
viking://user/<user_id>/memories/rules/
└── repository-license/
    ├── abstract.md          # Scenario 描述
    └── project-license.md   # 完整 Rule 记录
```

### 编译与搜索流程

```text
编译：规则文本 / 文件 / 目录 / URL
  -> 读取已有资源或解析导入新来源 -> 召回已有 active / paused 规则
  -> Compiler 提炼约束并生成变更计划
  -> 校验结构、原文证据与旧要求保留情况
  -> 写入 Rule / Scenario 并异步刷新索引

搜索：Agent 提交任务目标、审查对象、计划动作与已读事实
  -> 语义召回候选 Scenario
  -> 相关性判定服务 Jev 过滤高置信度无关的 Scenario
  -> 判定 active 规则的 applies_when 与 exception
  -> 返回结构化规则与完整 rendered 文本供 Agent 核验
```

关键判定与安全语义：
- **适用阈值**：默认返回适用性评分达到 `0.65` 的规则（公开接口不设固定 Top-K）。非空 `applies_when` 下，仅当例外评分达到阈值**且严格高于**适用性评分时才判定不适用（排除）；空 `applies_when` 下，例外评分达到阈值即判定不适用（排除）。
- **Jev 降级放行**：若 Jev 未配置、不可用或返回无效结果，受影响的候选规则会以 `judge="pass"`、`probability=1.0` 和 `warning` 放行。此处的 `1.0` 仅表示放行而非已确认概率，Agent 仍须核验条件与例外。
- **适用性 vs 合规性**：搜索只判定规则**是否适用**；是否**已满足**、**违反**或**证据不足**由 Agent 对照材料判定。空结果不能证明规则库无相关约束，`delivery.complete` 也只表示命中规则已完整交付。

### 生命周期

| 状态 | 编译候选 | 搜索候选 | 含义 |
| --- | --- | --- | --- |
| `active` | 是 | 是 | 已启用 |
| `paused` | 是 | 否 | 已暂停，长期保留，不参与到期清理 |
| `archived` | 否 | 否 | 逻辑删除（记录 `archived_at`），默认保留 30 天后定期物理清理 |

明确暂停/禁用使用 `PAUSE`；恢复暂停规则使用 `RESTORE`；删除/丢弃使用 `ARCHIVE`；`UPDATE` 保持原状态。当前编译接口不能恢复已 `archived` 的规则。

## 端到端实操（Python HTTP SDK）

### 前置条件

- 支持 Rule（Beta）的 OpenViking 服务，并配置可用的 Embedding 与 Compiler 模型（Compiler 默认复用服务端 VLM，可通过 `rules.compiler` 覆盖）。
- 安装支持 `rule_compile()` 与 `rule_search()` 的 Python HTTP SDK：

```bash
python -m pip install --upgrade openviking-sdk
```

编译和搜索需使用**同一用户身份**（建议使用测试账号以便清理）。

### 1. 编译规则并等待编译与索引任务

通过 `instruction` 提交单条要求，或通过 `options={"sources": ["./compliance-rules/"]}`（本地批量上传）/`options={"sources": ["viking://resources/compliance-rules"]}`（复用已导入资源）批量编译：

```python
import time
from openviking_sdk import SyncHTTPClient

client = SyncHTTPClient(url="http://localhost:1933", api_key="your-key")


def wait_for_task(task_id: str, timeout: int = 300) -> dict:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        current = client.get_task(task_id)
        if current is None:
            raise RuntimeError(f"Task not found: {task_id}")
        if current["status"] == "completed":
            return current
        if current["status"] in {"failed", "cancelled"}:
            raise RuntimeError(current)
        time.sleep(1)
    raise TimeoutError(f"Task still running: {task_id}")


task = client.rule_compile(
    instruction="检查灯塔（Lighthouse）演示项目的发布说明时，发布说明必须包含回滚步骤。",
)
result = wait_for_task(task["task_id"])["result"]
print("Operations:", result["operations"])

# 编译完成与写入后的索引刷新可能是两个独立任务
write_task_id = result.get("write_result", {}).get("task_id")
if write_task_id:
    wait_for_task(write_task_id)

for uri in result["written_uris"]:
    print(uri)
    print(client.read(uri))
```

检查生成的规则是否保留了触发条件、义务与原文证据。重复提交会返回 `NOOP`（已有规则覆盖）；`UNCERTAIN` 或 `REJECT` 会说明未写入原因。

### 2. 按具体任务召回规则

先读取审查对象，再将目标、对象、计划动作与已读证据写入 `task_context`：

```python
matches = client.rule_search(
    task_context=(
        "检查灯塔（Lighthouse）演示项目的发布说明。"
        "已读取发布说明全文：本次发布新增导出进度提示。"
        "计划核对发布要求，并列出需要补充的内容。"
    ),
)
print(matches["rendered"])
print("Warning:", matches.get("warning"))
print("Scenario selection:", matches.get("scenario_selection"))
```

### 3. 由 Agent 对照原文逐条核验

将完整的 `rendered` 文本与待审查内容一起交给 Agent：

```text
请依据附后的规则，分别检查灯塔（Lighthouse）演示项目的两份发布说明。

版本 A 全文：本次发布新增导出进度提示。
版本 B 全文：本次发布新增导出进度提示。回滚步骤：停止新版本服务，
切换到上一版本镜像，使用上一版本配置启动服务，并检查健康接口。

请逐条核对规则的适用条件和例外，引用规则 URI 与发布说明原文，
分别说明要求是已满足、违反还是证据不足，并列出需要补充的内容。本次只做文本检查。

以下是检索得到的完整规则：
（粘贴 rendered 输出）
```

Agent 对每条返回规则应执行：
1. 依据已读证据核验 `applies_when`（不臆测缺失事实）。
2. 检查 `exception` 例外，再对照 `content` 核验计划动作或文本。
3. 引用规则 URI 与原文证据，分别标明**已满足**、**违反**或**证据不足**（已满足的规则仍属于适用规则集）。
4. 当新事实实质改变任务情境时，重新发起 `rule_search`。

演示样例的预期结果：
- **版本 A**：缺少回滚步骤 → 违反，Agent 提示需补充。
- **版本 B**：包含回滚步骤 → 满足该规则（步骤实际可行性仍需部署验证）。

## 接入已有 Agent

- **VikingBot**：连接 OpenViking 后内置按需调用的 `openviking_rule_search` 工具（Beta），见 [VikingBot](../superagent/vikingbot.md)。
- **其他 Agent**：可结合 HTTP API / Python HTTP SDK 安装配套 Skill（将完整目录放入 Agent 的 Skills 目录）：
  - [add-rules](https://github.com/volcengine/OpenViking/tree/main/examples/skills/zh/add-rules) — 准备来源、编译并检查产物。
  - [openviking-rule-search](https://github.com/volcengine/OpenViking/tree/main/examples/skills/zh/openviking-rule-search) — 构造 `task_context`、召回并逐条核验规则。

## 相关文档

- [规则 API（Beta）](../reference/api/rules.md) — HTTP/SDK 参数、响应与错误处理
- [服务端配置](../reference/config/server.md) — `rules.compiler`、Jev 与归档清理配置
- [系统与运维 API](../reference/api/system-and-ops.md) — 轮询编译与索引后台任务
- [上下文模型](../concepts/context-model.md) — Resource、Memory 与 Skill 概览
- [VikingBot](../superagent/vikingbot.md) — 在 VikingBot 中使用 `openviking_rule_search`
