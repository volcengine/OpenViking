---
description: 记录并提交会话、管理 User 与 Peer 记忆作用域、通过 Agent Evolution 追踪经验复用、检查 memory_diff.json 审计记录，以及按需开启 Working Memory。
---

# 记忆与会话

OpenViking 会话用于记录对话消息，并在提交（commit）后提取值得保留的长期记忆（偏好、项目背景、事实与工作经验），避免每次新开会话都重复交代上下文。

| 场景 | 适合保留的信息 | 后续用途 |
| --- | --- | --- |
| 个性化回答 | 常用语言、摘要格式、表达偏好 | 无需重复说明即可按偏好组织回答 |
| 项目协作 | 项目背景、既有决定、文件命名规范 | 在新会话中无缝衔接项目工作 |
| 经验复用 | 排障思路、有效做法与注意事项 | 遇到类似问题时自动召回历史经验 |

记忆分类与提取机制见[上下文提取](../concepts/extraction.md)与[上下文模型](../concepts/context-model.md)；完整会话管理与记忆增删改查接口见[会话与记忆 API](../reference/api/sessions.md)。

## 前置条件

- **服务、CLI 与 Agent**：按[快速开始](../getting-started/quickstart.md)连接服务；如需通过 `ov chat` 验证召回，启用 [VikingBot](../superagent/vikingbot.md)。
- **同一用户身份**：CLI 与 Agent 必须连接**同一服务且使用同一用户身份**，新会话才能访问前面写入的记忆。
- **模型可用**：服务端需配置可用的记忆提取（VLM）和 Embedding 模型。建议用独立演示账号体验，方便后续清理。

## 会话生命周期：记录、提交、查看与召回

下面以虚构的“Cape 演示项目”走完 **创建会话 → 写入消息 → 提交 → 查看生成记忆 → 新会话召回** 闭环。

### 1. 记录并提交会话

使用 `--no-auto-commit` 创建会话以手动控制提交时机，写入项目评审约定后提交：

```bash
ov session new --session-id cape-docs-a --no-auto-commit

ov session add-message cape-docs-a --role user --content "这是虚构的 Cape 演示项目。我们每次评审只讨论两项风险，摘要使用中文三条要点，交付文件统一命名为 cape-review.csv。以后准备 Cape 演示项目评审时请遵循这些约定。"

ov session commit cape-docs-a
```

记下返回的 `task_id` 与 `archive_uri`。返回 `accepted` 表示消息已归档且记忆提取已入队后台处理，此时尚未完成生成。

### 2. 查看生成的记忆

轮询任务直至状态变为 `completed`（若为 `failed` 或 `cancelled`，先查看报错原因）：

```bash
ov task status <task_id>
```

读取归档目录下的 `memory_diff.json`，从 `operations.adds` 或 `operations.updates` 中复制记忆 URI 查看正文：

```bash
ov read "<archive_uri>/memory_diff.json"
ov read "<记忆 URI>"
```

确认正文保留了三项约定：每次评审两项风险、三条中文摘要要点、交付文件名 `cape-review.csv`。具体文件名和分类随提取策略变化，以实际返回 URI 为准。如需直接修改、删除或列举记忆，可在 Studio 中操作或调用[会话与记忆 API](../reference/api/memory.md)。

### 3. 在新会话中召回

使用同一身份开启新会话，只提供项目名与任务，不再重复约定：

```bash
ov chat --session cape-docs-b -m "请检索已保存的 Cape 演示项目记忆，按项目约定准备下一次评审提纲，并说明建议的交付文件名。请引用使用的记忆 URI。"
```

结合工具调用输出或 Bot 日志逐段核对：

| 环节 | 核对重点 |
| --- | --- |
| 保存 | `memory_diff.json` 记录了变更，记忆正文包含三项约定 |
| 召回 | 检索工具返回了对应记忆 URI 与内容 |
| 使用 | 提纲留出两项风险、三条中文摘要要点和 `cape-review.csv`，并引用召回 URI |

再开启一个无关会话，检查无关任务不会混入 Cape 演示项目格式：

```bash
ov chat --session cape-docs-c -m "17 加 25 等于多少？"
```

回答应聚焦于 `42`，无需带入项目评审规范。

### 4. 常见问题排查

| 现象 | 排查方式 |
| --- | --- |
| 提交返回 `skipped` | 没有可归档的新消息；用 `ov session get cape-docs-a` 检查消息状态 |
| 任务失败或长时间未完成 | 查看 `ov task status <task_id>` 报错、模型连通性与服务端记忆配置 |
| 未生成预期记忆 | 核对原消息、`memory_diff.json` 与生效策略（相同信息可能已存在） |
| 新会话未召回已保存记忆 | 确认 CLI 与 Agent 的服务地址、用户身份、记忆范围一致且检索工具可用 |
| 已召回但回答未使用 | 检查工具返回与提示词，要求 Agent 依据召回记忆修订回答 |

体验结束后，可根据 `memory_diff.json` 在 Studio 中定位并清理演示记忆（若本次更新了已有记忆，先确认内容再修改或删除）。

## User 与 Peer 记忆作用域

OpenViking 的记忆按两级作用域隔离（账号与用户隔离模型详见[租户、用户与 Peer 隔离](tenancy-and-peers.md)）：

| 作用域 | 存储路径 | 用途 |
| --- | --- | --- |
| **用户记忆（Self）** | `viking://~/memories/...`（展开为 `viking://user/{user_id}/memories/...`） | 当前认证用户自身的画像、偏好、实体、事件与经验 |
| **Peer 记忆** | `viking://~/peers/{peer_id}/memories/...` | 同一用户下针对特定稳定协作对象（如外部联系人、评审 Agent、子项目角色）的独立记忆 |

为特定 Peer 记录并提取记忆时，在会话策略中启用 `peer` 提取，并在消息上携带 `--peer-id`：

```bash
curl -sS -X POST "$OV_URL/api/v1/sessions" \
  -H "X-API-Key: $ALICE_KEY" \
  -H "Content-Type: application/json" \
  -d '{"session_id":"peer-review-a","auto_commit_policy":null,"memory_policy":{"self":{"enabled":false},"peer":{"enabled":true},"memory_types":["preferences"]}}'

ov session add-message peer-review-a --role user --peer-id review-agent \
  --content "评审建议请按问题、影响、建议三列表格整理。"
ov session commit peer-review-a
```

后续检索或浏览时，可通过 `--actor-peer-id <peer_id>` 将该请求的 Peer 视图限定到单个对象（访问其他 Peer 将被拒绝；用户自身记忆与共享资料仍按原权限可见）。

## 通过 Agent Evolution 追踪经验复用

当会话策略启用 `experiences`（且 `agent_evolution.enabled` 开启）并产出至少一个任务案例（`case`）时，系统会自动沉淀可复用的**经验记忆（Experience）**（`viking://~/memories/experiences/...`）与任务**轨迹（Trajectory）**。

通过 HTTP Agent Evolution 接口（参数详见[记忆与 Agent 进化 API](../reference/api/memory.md)）可追踪某条经验被显式读取后的应用轨迹与结果分布：

- `GET /api/v1/agent-evolution/experiences/trajectories?experience_uri=...`：分页列出当前用户空间中成功读取该经验的轨迹（支持 UTC `start_date` / `end_date` 过滤）。
- `GET /api/v1/agent-evolution/experiences/outcomes?experience_uri=...`：按 `success`、`failure`、`partial`、`unknown`、`unfinished` 五类统计结果分布。

关键边界：
- 仅当插件通过会话 `add-message` 记录了一次成功的 OpenViking `read`，且该次 `session commit` 产出轨迹时才会建立关联；Hook 自动召回**不计入**显式读取。
- 读取关联只表示轨迹曾读过该经验，并不证明 Agent 一定遵循了它或结果由它导致。
- 旧版本创建且尚未重建索引的轨迹不含结果标签，不会计入结果分布统计。

## 存储结构与审计记录（`memory_diff.json`）

会话数据按标准目录存放在用户空间下（访问本人会话请使用 `viking://~/sessions/{session_id}` 或完整规范 URI；旧写法 `viking://user/sessions/{session_id}` 与 `viking://session/{session_id}` 均已被拒绝）：

```text
viking://user/{user_id}/sessions/{session_id}/
├── messages.jsonl            # 当前未归档消息
├── .abstract.md              # 会话 L0 摘要（开启 Working Memory 时生成）
├── .overview.md              # 会话 L1 概览（开启 Working Memory 时生成）
├── history/
│   ├── archive_001/
│   │   ├── messages.jsonl    # 阶段 1 写入
│   │   ├── .abstract.md      # 阶段 2 写入（开启 Working Memory 时）
│   │   ├── .overview.md      # 阶段 2 写入（开启 Working Memory 时）
│   │   ├── memory_diff.json  # 阶段 2 写入（记忆变更审计日志）
│   │   └── .done             # 阶段 2 完成标记
│   └── archive_NNN/
└── tools/
    └── {tool_id}/tool.json
```

每次归档后台处理完成后都会写入 `memory_diff.json`（读取前应确认对应 `task_id` 已完成）：

```json
{
  "archive_uri": "viking://user/alice/sessions/chat_001/history/archive_001",
  "extracted_at": "2026-04-21T10:00:00Z",
  "operations": {
    "adds": [
      {
        "uri": "viking://user/alice/memories/profile.md",
        "memory_type": "profile",
        "after": "新创建的文件内容"
      }
    ],
    "updates": [
      {
        "uri": "viking://user/alice/memories/entities/project.md",
        "memory_type": "entities",
        "before": "修改前的文件内容",
        "after": "修改后的文件内容"
      }
    ],
    "deletes": [
      {
        "uri": "viking://user/alice/memories/entities/old.md",
        "memory_type": "entities",
        "deleted_content": "被删除的文件内容"
      }
    ]
  },
  "skipped_operations": [
    {
      "memory_type": "events",
      "page_id": 101,
      "reason_code": "invalid_ranges",
      "reason": "无法解析出有效的事件范围"
    }
  ],
  "summary": {
    "total_adds": 1,
    "total_updates": 1,
    "total_deletes": 1,
    "total_skipped": 1
  }
}
```

| 字段 | 含义 |
| --- | --- |
| `operations.adds` | 新增的记忆文件（仅含 `after`） |
| `operations.updates` | 修改的记忆文件（含 `before` 和 `after`）；无实际变化的更新不计入，但正文未变而元数据变化时仍可能记录 |
| `operations.deletes` | 删除的记忆文件（含 `deleted_content`） |
| `skipped_operations` | 因校验或策略跳过的候选操作及固定的错误码 `reason_code`（不产生文件变更） |
| `summary` | 各类操作计数（无变更且无跳过时仍写入全零结构） |

## Working Memory（默认关闭，按需开启）

OpenViking 默认设置 `working_memory.enabled=false`。在此默认值下，commit **仍会保存原始消息并调度长期记忆抽取**——该开关**不影响**长期记忆、召回、用户画像或工具，仅跳过生成归档 `overview` 与 checkpoint 摘要。

- **按次开启**：调用 `POST /api/v1/sessions/{id}/commit` 时传入布尔值 `enable_working_memory: true`（仅覆盖本次 commit，不改动其他策略字段；响应返回 `effective_enable_working_memory`）。
- **按策略开启**：在 Studio 或会话/用户策略 API 中显式开启 `working_memory.enabled`。

若要为没有已保存策略的用户设置部署默认值，请将以下配置合并到 `~/.openviking/ov.conf`，然后重启服务端。

```json
{
  "server": {
    "user_config_defaults": {
      "memory_policy": {
        "working_memory": {"enabled": true}
      }
    }
  }
}
```

`user_config_defaults` 应放在 `server` 下，而不是 `ov.conf` 根级。显式会话/用户策略和按次 commit 设置仍优先。

各集成默认行为：

| 集成 | 默认行为 | 显式开启方式 |
| --- | --- | --- |
| Claude Code、Codex / TraeCode CLI、OpenCode | 使用宿主原生历史，不自动注入归档 | `resumeArchiveInject: true`（仅补充注入已有归档，不触发摘要生成） |
| pi 官方扩展 | 使用 pi 原生压缩 | `takeoverEnabled: true` |
| OpenClaw | `contextManagementMode: "native"` | `contextManagementMode: "openviking"` |
| VikingBot | `session_context_enabled: true`（显式请求 WM） | 设为 `false` 切回本地模式 |
| LangChain / LangGraph | 中间件默认 `include_session_context=False`（推荐搭配 `history_factory` 捕获原生历史） | 旧版 OpenViking 历史适配器需显式开启 WM |

> 从旧版本升级、排空在途队列、导出旧托管会话历史或回滚注意事项，见[升级与迁移指南](../operate/deployment/upgrade.md#working-memory-migration)。

## 相关文档

- [上下文提取](../concepts/extraction.md) — 会话两阶段提交、V3 记忆提取与 Agent Evolution 机制
- [上下文模型](../concepts/context-model.md) — 内置记忆类型、`soul.md` 与 L0/L1/L2 分层
- [会话与记忆 API](../reference/api/sessions.md) — commit、归档、上下文与记忆管理接口
- [检索](retrieval.md) — 路径范围限定、标签过滤、时间衰减与上下文组装检索
- [插件开发与能力对照](../agents/plugin-development.md) — 各集成插件的捕获、提交与召回能力
- [VikingBot](../superagent/vikingbot.md) — 会话上下文模式与 CLI 对话配置
