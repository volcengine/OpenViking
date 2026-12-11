---
description: 理解 OpenViking 的会话生命周期、两阶段提交归档、结构化记忆提取、Agent Evolution 与 memory_diff.json 审计机制。
---

# 会话与记忆

会话（Session）用于记录多轮 Agent 交互、追踪被引用的上下文、将对话历史压缩为 L0/L1 归档，并驱动长期记忆提取与演化。

## 会话生命周期与消息模型

会话遵循 **创建 → 交互 → 提交** 三个阶段。使用前必须显式创建会话，按 ID 获取会话不会隐式新建。

每条消息（`msg_{UUID}`）包含 `role`（`user` 或 `assistant`）、时间戳以及一个或多个带类型的消息片段（Part）：

| Part 类型 | 承载内容 | 在记忆提取中的作用 |
| --- | --- | --- |
| `TextPart` | 文本内容 | 核心对话语料 |
| `ImagePart` | 图片 URL（含 `detail`） | 提取记忆时由已配置的 VLM 转为文本描述 |
| `ContextPart` | 上下文引用（`uri`、`context_type`、`abstract`） | 记录本轮回答实际引用了哪些上下文 |
| `ToolPart` | 工具调用入参与输出 | 为任务案例（case）和执行轨迹（trajectory）提供依据 |

具体使用步骤与接口参数见[记忆与会话指南](../guides/features/memory-and-sessions.md)和[会话与记忆 API](../reference/api/sessions-and-memory.md)。

## 两阶段提交与归档

会话提交（`commit`）将请求内完成的轻量归档与耗时的后台 LLM 摘要、记忆提取拆分为两个阶段：

### 阶段 1：归档准备（请求内同步完成）

1. 在会话路径锁保护下分配归档编号（`archive_001`、`archive_002`…），按提交参数划分归档消息与保留消息（默认归档全部当前消息，也可按参数保留最近若干条消息或轮次）。
2. 将归档切片写入 `history/archive_NNN/messages.jsonl`，并向持久化队列投递后台任务。
3. 更新活跃消息文件 `messages.jsonl`。
4. 返回 `status: "accepted"` 及用于追踪阶段 2 的 `task_id`。若无可归档消息，则返回 `status: "skipped"` 且 `task_id: null`，不创建后台任务。

### 阶段 2：摘要生成与记忆提取（后台异步完成）

5. 调用 LLM 生成结构化会话摘要，写入归档目录下的 `.abstract.md`（L0）和 `.overview.md`（L1）。
6. 执行结构化记忆提取，并将变更合并写回用户（或 Peer）记忆空间。
7. 在归档目录下写入记忆变更审计日志 `memory_diff.json`。
8. 写入 `.done` 完成标记。

归档摘要遵循统一的结构化大纲：

```markdown
# 会话摘要

**一句话概述**: [主题]: [意图] | [结果] | [状态]

## Analysis
关键步骤列表

## Primary Request and Intent
用户的核心目标

## Key Concepts
关键技术概念

## Pending Tasks
未完成的任务
```

## 记忆提取与 Agent Evolution

<MemoryExtractionDiagram />

在阶段 2 中，`SessionCompressorV3` 根据生效的记忆策略，编排基于 Schema 的记忆提取（`ExtractLoop`）与增量补丁合并（`MemoryUpdater`）：

- **命名空间路由**：提取结果写入当前用户记忆空间（`viking://~/memories/...`）；当对话涉及稳定 Peer 且记忆策略允许时，相关记忆会写入 `viking://user/{user_id}/peers/{peer_id}/memories/...`。
- **内置与自定义类型**：支持 `profile`、`preferences`、`entities`、`events`、`cases`、`trajectories`、`experiences` 以及自定义模板（见[上下文模型](context-model.md)）。
- **基于已有记忆的合并更新**：提取过程会参考当前已有记忆，按需执行新增、合并修改或删除；受 Schema、写入权限与输出校验约束，并非每次提交都会产生新记忆。
- **Agent Evolution 触发条件**：在 `memory_policy.memory_types` 中包含 `experiences` 时，系统会启用完整的 Agent Evolution 流水线并自动激活 `cases` 与 `trajectories`（前提是生效的 `agent_evolution.enabled` 开关已开启）。若未包含 `experiences`，即使显式传入 `cases` 和 `trajectories` 也会直接忽略（不报错）。此外，只有本次提取产出至少一个 `case` 时，后续才会生成 `trajectory`、`experience` 或已启用的会话技能（session skill）。经验使用情况与执行结果分布可通过[会话与记忆 API](../reference/api/sessions-and-memory.md)查询，内部离线训练模块不属于公开 API。

## 记忆审计记录（`memory_diff.json`）

每次归档后台处理完成后都会在 `history/archive_NNN/` 下写入 `memory_diff.json`，用于审计与回溯（读取前应确认提交对应的 `task_id` 已完成）：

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

## 存储结构与约束

```text
viking://user/{user_id}/sessions/{session_id}/
├── messages.jsonl            # 当前未归档消息
├── .abstract.md              # 会话 L0 摘要
├── .overview.md              # 会话 L1 概览
├── history/
│   ├── archive_001/
│   │   ├── messages.jsonl    # 阶段 1 写入
│   │   ├── .abstract.md      # 阶段 2 写入
│   │   ├── .overview.md      # 阶段 2 写入
│   │   ├── memory_diff.json  # 阶段 2 写入（审计日志）
│   │   └── .done             # 阶段 2 完成标记
│   └── archive_NNN/
└── tools/
    └── {tool_id}/tool.json
```

访问本人会话请使用 `viking://~/sessions/{session_id}`（服务端展开为 `viking://user/{user_id}/sessions/{session_id}`）或完整规范 URI；旧写法 `viking://user/sessions/{session_id}` 与 `viking://session/{session_id}` 均已被拒绝。

## 相关文档

- [上下文模型](context-model.md) — 内置记忆类型、`soul.md` 与 L0/L1/L2 分层
- [Viking URI](viking-uri.md) — 用户、Peer 与会话命名空间规范
- [可靠性与恢复](reliability.md) — 路径锁、队列完成语义与崩溃恢复
- [记忆与会话指南](../guides/features/memory-and-sessions.md) — 端到端实操流程
