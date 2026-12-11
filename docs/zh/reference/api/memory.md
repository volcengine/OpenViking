---
description: 长期记忆存储结构、记忆提取变更审计、记忆召回、规则入口及 Agent 进化查询的 HTTP API 参考。
---

# 记忆与 Agent 进化 API

长期记忆由[会话提交](sessions.md)触发提取并写入用户或 Peer 记忆命名空间，直接读写与检索分别通过[内容 API](content.md)、[文件系统 API](filesystem.md) 和[检索 API](retrieval.md)完成。

鉴权、标准响应格式和错误码见 [HTTP API 与 SDK 约定](overview.md)；操作指南与架构概念见 [记忆与会话指南](../../guides/features/memory-and-sessions.md) 与 [会话与记忆概念](../../concepts/sessions-and-memory.md)。

## 端点总览

| 方法 | 路径 | 说明 | 支持入口 |
| --- | --- | --- | --- |
| `POST` | `/api/v1/search/recall` | 已弃用：基于 `POST /api/v1/search/search`（`mode="context"`）的兼容预设 | 仅 HTTP（已弃用） |
| `POST` | `/api/v1/rules/compile` | 提交后台规则编译任务 | HTTP、Python（[规则 API](rules.md)） |
| `POST` | `/api/v1/rules/search` | 检索适用于当前任务的 active 规则 | HTTP、Python（[规则 API](rules.md)） |
| `GET` | `/api/v1/agent-evolution/experiences/trajectories?experience_uri={experience_uri}` | 分页列出读取过指定 Experience 的轨迹 | 仅 HTTP |
| `GET` | `/api/v1/agent-evolution/experiences/outcomes?experience_uri={experience_uri}` | 聚合关联轨迹的结果分布 | 仅 HTTP |

---

## 内置记忆类型与存储

记忆存放在当前认证用户的规范 URI `viking://user/{user_id}/memories/` 下（基于 URI 的接口同样接受个人目录别名 `viking://~/memories/`）；支持 Peer 的记忆类型也存放在 `viking://user/{user_id}/peers/{peer_id}/memories/` 下。

| 分类 | 规范 Self 路径 | 说明 |
| --- | --- | --- |
| `profile` | `viking://user/{user_id}/memories/profile.md` | 用户个人信息 |
| `preferences` | `viking://user/{user_id}/memories/preferences/` | 按主题分类的用户偏好 |
| `entities` | `viking://user/{user_id}/memories/entities/` | 重要实体（人物、项目等） |
| `events` | `viking://user/{user_id}/memories/events/` | 重要事件 |
| `cases` | `viking://user/{user_id}/memories/cases/` | 可训练、可评估的任务案例 |
| `trajectories` | `viking://user/{user_id}/memories/trajectories/` | 从 Agent 任务轨迹提炼的可复用操作契约 |
| `experiences` | `viking://user/{user_id}/memories/experiences/` | 可复用的执行经验 |
| `tools` | `viking://user/{user_id}/memories/tools/` | 工具使用经验与最佳实践（默认关闭） |
| `skills` | `viking://user/{user_id}/memories/skills/` | 技能执行经验与工作流策略（默认关闭） |

说明：
- 实际提取范围取决于生效的 `memory_policy` 和 Agent 进化配置。部署模板可扩展或覆盖内置 Registry，账号级记忆模板管理接口见 [管理与权限 API](admin.md)。
- `memories/soul.md` 是静态 Agent 指令文件，创建用户工作区时按默认正文初始化（老用户在下次 Self 记忆提取时缺失则自动补齐）。该文件通过[内容与文件系统 API](content.md)直接编辑，不参与会话提交的自动记忆提取或合并；已有 `soul.md` 与 `identity.md` 保持不变。
- 若需直接列出、读取、编辑或删除单条记忆文件，请调用[文件系统 API](filesystem.md)和[内容 API](content.md)。

---

## 记忆提取变更审计（`memory_diff.json`）

`POST /api/v1/sessions/{session_id}/commit` 的后台 Phase 2 长期记忆提取完成后，会在归档目录写入 `<archive_uri>/memory_diff.json` 供审计回溯（即使无变更或无跳过，也会写入全零计数结构），可通过[内容 API](content.md)读取。

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `archive_uri` | string | 本次提交的归档目录 URI |
| `extracted_at` | string | ISO 8601 提取时间戳 |
| `operations.adds` | array | 新增记忆（`uri`、`memory_type`、`after`） |
| `operations.updates` | array | 更新记忆（`uri`、`memory_type`、`before`、`after`） |
| `operations.deletes` | array | 删除记忆（`uri`、`memory_type`、`deleted_content`） |
| `skipped_operations` | array | 策略性跳过项（`memory_type`、`page_id`、`reason_code`、`reason`），不对应文件变更 |
| `summary` | object | 统计计数：`total_adds`、`total_updates`、`total_deletes`、`total_skipped` |

```json
{
  "archive_uri": "viking://user/alice/sessions/a1b2c3d4/history/archive_001",
  "extracted_at": "2026-04-21T10:00:00Z",
  "operations": {
    "adds": [{"uri": "viking://user/alice/memories/profile.md", "memory_type": "profile", "after": "后端工程师，主力语言 Go。"}],
    "updates": [{"uri": "viking://user/alice/memories/preferences/style.md", "memory_type": "preferences", "before": "简洁", "after": "简洁分点回复"}],
    "deletes": []
  },
  "skipped_operations": [{"memory_type": "events", "page_id": 101, "reason_code": "invalid_ranges", "reason": "无法解析出有效的事件范围"}],
  "summary": {"total_adds": 1, "total_updates": 1, "total_deletes": 0, "total_skipped": 1}
}
```

---

## 记忆召回与规则

### 记忆召回

检索记忆并组装可直接注入的上下文块时，请调用 `POST /api/v1/search/search` 并指定 `mode="context"`（详见[检索 API](retrieval.md)）。服务端 MCP 同样以 `search(mode="context")` 暴露该能力，没有独立的 `recall` 工具。

- **已弃用**：`POST /api/v1/search/recall` 仅为旧调用方保留，是 `search(mode="context")` 叠加 `purpose="coding"` 和 v1 默认值的预设，响应带有 `Deprecation: true` 头，新接入请勿使用。

### 规则（Beta）

编译生成的行为约束以 Markdown 存储在 `viking://user/{user_id}/memories/rules` 下：

- `POST /api/v1/rules/compile`：接收 `instruction`（最多 64,000 字符）和/或最多 16 个可解析文本的 `sources`（已有 `resource_uri` 或资源导入请求），返回 HTTP `202` 与 `rul_` 后台任务（`task_type="rule_compile"`）。
- `POST /api/v1/rules/search`：接收必填 `task_context`（1–64,000 字符）与可选 `rule_probability_threshold`（`0`–`1`，默认 `0.65`），返回 HTTP `200` 及匹配的 active `rules`、`scenarios`、`rendered`、`delivery`、`scenario_selection` 与可选 `judge`/`warning`。

完整请求/响应契约与错误说明见 [规则 API（Beta）](rules.md)。

---

## Agent 进化

以下接口仅提供 HTTP API，用于查询与某条 Experience 显式读取记录关联的 Trajectory 及其结果分布，查询范围限于当前认证用户命名空间内的 Experience 与 Trajectory。

**关联前提**：客户端或插件须通过 `POST /api/v1/sessions/{session_id}/messages` 记录一次成功的 OpenViking `read` 工具调用，且包含该记录的会话提交成功提取出 Trajectory（个人目录别名 `viking://~/memories/experiences/...` 按会话所属用户解析）。自动召回或 hook 注入不计为显式读取；未产出 Trajectory 的提交不会增加 `total`。读取仅建立关联，不能证明 Agent 遵循了该经验或该经验直接导致了结果。

### 查询 Experience 应用轨迹

`GET /api/v1/agent-evolution/experiences/trajectories?experience_uri={experience_uri}`

| 查询参数 | 类型 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- | --- |
| `experience_uri` | string | 是 | - | 当前用户空间内的 Experience 文件 URI |
| `limit` | int | 否 | `50` | 单页数量（`1`–`1000`） |
| `offset` | int | 否 | `0` | 从零开始的结果偏移量 |
| `start_date` | string | 否 | - | Trajectory 创建日期下界（包含），UTC `YYYY-MM-DD` |
| `end_date` | string | 否 | - | Trajectory 创建日期上界（包含），UTC `YYYY-MM-DD` |

**HTTP API**

```bash
curl "http://localhost:1933/api/v1/agent-evolution/experiences/trajectories?experience_uri=viking://user/default/memories/experiences/exchange.md&limit=50&offset=0&start_date=2026-08-01&end_date=2026-08-10" \
  -H "X-API-Key: your-key"
```

**响应**

```json
{
  "status": "ok",
  "result": {
    "experience_uri": "viking://user/default/memories/experiences/exchange.md",
    "items": [
      {
        "uri": "viking://user/default/memories/trajectories/exchange_20260805020000.md",
        "name": "exchange_20260805020000.md",
        "description": "处理换货请求",
        "created_at": "2026-08-05T02:00:00Z",
        "updated_at": "2026-08-05T02:00:00Z"
      }
    ],
    "total": 1,
    "limit": 50,
    "offset": 0,
    "has_more": false
  }
}
```

`items` 中每条记录仅返回索引中实际存在的字段（`uri`、`name`、`description`、`created_at`、`updated_at`）。

### 查询 Experience 结果分布

`GET /api/v1/agent-evolution/experiences/outcomes?experience_uri={experience_uri}`

使用精确标量标签聚合统计关联 Trajectory 在五种结果状态下的数量（无需读取全部 Trajectory 文件）。接收必填 `experience_uri` 与可选 UTC `YYYY-MM-DD` 闭区间 `start_date` / `end_date`。

**HTTP API**

```bash
curl "http://localhost:1933/api/v1/agent-evolution/experiences/outcomes?experience_uri=viking://user/default/memories/experiences/exchange.md&start_date=2026-08-01&end_date=2026-08-10" \
  -H "X-API-Key: your-key"
```

**响应**

```json
{
  "status": "ok",
  "result": {
    "experience_uri": "viking://user/default/memories/experiences/exchange.md",
    "outcome_distribution": [
      {"outcome": "success", "count": 4},
      {"outcome": "failure", "count": 1},
      {"outcome": "partial", "count": 0},
      {"outcome": "unknown", "count": 0},
      {"outcome": "unfinished", "count": 0}
    ]
  }
}
```

固定返回全部五个分桶（`success`、`failure`、`partial`、`unknown`、`unfinished`）。旧版创建且尚未重新索引的 Trajectory 不含 outcome 标签，不计入统计。

## 相关文档

- [会话 API](sessions.md)
- [检索 API](retrieval.md)
- [规则 API（Beta）](rules.md)
- [资源与内容 API](content.md)
- [管理与权限 API](acl.md)
- [记忆与会话指南](../../guides/features/memory-and-sessions.md)
