---
description: 长期记忆存储结构、记忆提取变更审计、旧版召回、规则入口及 Agent 进化查询的 HTTP API 参考。
---

# 记忆与 Agent 进化 API

长期记忆由[会话提交](sessions.md)触发记忆提取，存放在当前认证用户的规范 URI `viking://user/{user_id}/memories/` 下（基于 URI 的接口同样接受个人目录别名 `viking://~/memories/`；支持 Peer 的记忆类型也存放在 `viking://user/{user_id}/peers/{peer_id}/memories/` 下），直接读写与检索分别通过[内容 API](content.md)、[文件系统与 WebDAV API](filesystem.md) 和[检索 API](retrieval.md)完成。

鉴权、标准响应格式和错误码见 [HTTP API 与 SDK 约定](overview.md)；操作指南与架构说明见 [记忆与会话指南](../../features/memory-and-sessions.md) 与 [上下文提取](../../concepts/extraction.md)。

## 端点总览

| 方法 | 路径 | 权限 | 说明 |
|---|---|---|---|
| `POST` | `/api/v1/search/recall` | `USER / ADMIN` | 已弃用：基于 `POST /api/v1/search/search`（`mode="context"`）的兼容预设 |
| `POST` | `/api/v1/compile` | `USER / ADMIN` | 提交后台规则编译任务（[规则 API](rules.md)） |
| `POST` | `/api/v1/rules/search` | `USER / ADMIN` | 检索适用于当前任务的 active 规则（[规则 API](rules.md)） |
| `GET` | `/api/v1/agent-evolution/experiences/trajectories?experience_uri={experience_uri}` | `USER / ADMIN` | 分页列出显式读取过指定 Experience 的轨迹 |
| `GET` | `/api/v1/agent-evolution/experiences/outcomes?experience_uri={experience_uri}` | `USER / ADMIN` | 统计关联轨迹的结果分布 |
| `GET` | `/api/v1/agent-evolution/experiences/usage?experience_uri={experience_uri}` | `USER / ADMIN` | 统计指定 Experience 的自动召回与注入次数 |

## 记忆存储与提取变更审计

内置 Self 记忆分类（实际提取范围取决于 `memory_policy`、Agent 进化配置与部署模板；账号级记忆模板管理接口见[管理 API](admin.md)）：

| 分类 | 规范 Self 路径 | 说明 |
|---|---|---|
| `profile` | `viking://user/{user_id}/memories/profile.md` | 用户个人信息 |
| `preferences` | `viking://user/{user_id}/memories/preferences/` | 按主题分类的用户偏好 |
| `entities` | `viking://user/{user_id}/memories/entities/` | 重要实体（人物、项目等） |
| `events` | `viking://user/{user_id}/memories/events/` | 重要事件 |
| `cases` | `viking://user/{user_id}/memories/cases/` | 可训练、可评估的任务案例 |
| `trajectories` | `viking://user/{user_id}/memories/trajectories/` | 从 Agent 任务轨迹提炼的可复用操作契约 |
| `experiences` | `viking://user/{user_id}/memories/experiences/` | 可复用的执行经验 |
| `tools` | `viking://user/{user_id}/memories/tools/` | 工具使用知识（默认关闭） |
| `skills` | `viking://user/{user_id}/memories/skills/` | 技能工作流知识（默认关闭） |

- `memories/soul.md` 存放静态 Agent 指令，创建工作区时按默认正文初始化（老用户在下次 Self 记忆提取时缺失则自动补齐）。通过[内容 API](content.md)直接编辑，不参与会话提交的自动记忆提取或合并，已有 `soul.md`/`identity.md` 保持不变。
- `POST /api/v1/sessions/{session_id}/commit` 的 Phase 2 长期记忆提取完成后，服务端会在归档目录写入 `<archive_uri>/memory_diff.json`（无变更时也会写入全零计数结构），可通过[内容 API](content.md)读取：

```json
{
  "archive_uri": "viking://user/alice/sessions/a1b2c3d4/history/archive_001",
  "extracted_at": "2026-04-21T10:00:00Z",
  "operations": {
    "adds": [{"uri": "viking://user/alice/memories/profile.md", "memory_type": "profile", "after": "后端工程师，主力语言 Go。"}],
    "updates": [{"uri": "viking://user/alice/memories/preferences/style.md", "memory_type": "preferences", "before": "简洁", "after": "简洁分点回复"}],
    "deletes": [{"uri": "viking://user/alice/memories/preferences/old.md", "memory_type": "preferences", "deleted_content": "旧偏好记录"}]
  },
  "skipped_operations": [{"memory_type": "events", "page_id": 101, "reason_code": "invalid_ranges", "reason": "无法解析出有效的事件范围"}],
  "summary": {"total_adds": 1, "total_updates": 1, "total_deletes": 1, "total_skipped": 1}
}
```

## 记忆召回

### 召回上下文（已弃用）

`POST /api/v1/search/recall` · 权限：`USER / ADMIN`

已弃用的兼容预设，底层转发至 `POST /api/v1/search/search`（`mode="context"`）并叠加 `purpose="coding"` 与 v1 默认值。响应头包含 `Deprecation: true` 与 `Link: </api/v1/search/search>; rel="successor-version"`；新接入请直接调用[检索 API](retrieval.md)（服务端 MCP 同样以 `search(mode="context")` 暴露，无独立 `recall` 工具）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `query` | Body | string | 是 | — | 召回查询文本 |
| `quotas` | Body | object \| `null` | 否 | v1 默认值 | 各分类配额上限，覆盖合并至 v1 默认值；显式传 `null` 改用 `purpose` 预设 |
| `max_chars` | Body | int | 否 | `6500` | 旧版 v1 别名：未传 `max_tokens` 时折算为 `max(64, round(max_chars / 4))` |
| `min_score` | Body | float | 否 | `0.1` | 旧版 v1 别名：未传 `score_threshold` 时映射为最低分阈值 |
| `render` | Body | bool \| `"full"` \| `"compact"` | 否 | `true` | 旧版 v1 别名：`false` 不渲染文本；`"compact"` 映射为 `detail="abstract"` |
| `session_id` | Body | string | 否 | `null` | 用于查询扩展与跨轮去重的会话 ID |
| `query_expansion` | Body | `"off"` \| `"auto"` | 否 | `"auto"` | 有界会话查询扩展开关 |
| `max_tokens` | Body | int | 否 | `1600` | token 预算（`64`–`32000`，覆盖 `max_chars`） |
| `purpose` | Body | `"chat"` \| `"coding"` | 否 | `"coding"` | `quotas` 为 `null` 时使用的配额预设 |
| `detail` | Body | string \| object | 否 | `null` | 全局或分分类的展开层级上限（`abstract`、`overview`、`full`） |
| `score_threshold` | Body | float | 否 | `0.1` | 最低相关性分数（覆盖 `min_score`） |
| `dedup_turns` | Body | int | 否 | `5`（有会话）/ `0` | 后续 N 次召回跳过已返回 URI（`0`–`100`） |
| `exclude_uris` | Body | string[] | 否 | `[]` | 无状态排除 URI 列表（最多 200 个） |
| `peer_scope` | Body | `"actor"` \| `"all"` | 否 | `"all"` | Peer 可见范围 |
| `other_peer_penalty` | Body | float \| object | 否 | `null` | 非当前 Peer 命中的降权系数 |
| `rewrite` | Body | bool \| `"auto"` | 否 | `false` | 服务端摘要改写开关 |
| `rewrite_max_bullets` | Body | int | 否 | `6` | 摘要要点上限（`1`–`20`） |
| `telemetry` | Body | bool \| object | 否 | `false` | 是否返回操作遥测摘要 |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/search/recall \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"query": "部署鉴权规范", "session_id": "a1b2c3d4", "max_tokens": 1600}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "entries": [
      {"uri": "viking://user/alice/memories/preferences/auth.md", "category": "preferences", "score": 0.78, "detail": "abstract", "text": "优先使用 Bearer API Key。", "origin": "self"}
    ],
    "rendered": "<memory uri=\"viking://user/alice/memories/preferences/auth.md\" type=\"preferences\" score=\"0.78\" detail=\"abstract\">\n优先使用 Bearer API Key。\n</memory>",
    "digest": "",
    "stats": {
      "candidates": 6,
      "returned": 1,
      "max_tokens": 1600,
      "used_tokens": 48,
      "deprecated": {"endpoint": "/api/v1/search/recall", "successor": "/api/v1/search/search", "successor_body": {"mode": "context"}, "aliases_used": []}
    }
  }
}
```

**返回字段**：与 `POST /api/v1/search/search`（`mode="context"`）结构一致，另附 `stats.deprecated`（`endpoint`、`successor`、`successor_body`、`aliases_used`）。常见错误：`400 INVALID_ARGUMENT`（未知顶层字段或未知 `quotas`/`detail` 键）。
**SDK**：仅 HTTP（已弃用，请迁移至 `search` 的 `mode="context"`）

## 规则（Beta）

编译生成的行为约束以 Markdown 存储在 `viking://user/{user_id}/memories/rules/` 下。完整生命周期操作（`NEW`/`UPDATE`/`REPLACE`/`PAUSE`/`RESTORE`/`ARCHIVE`）与裁判降级说明见 [规则 API（Beta）](rules.md)。

### 编译规则

`POST /api/v1/compile` · 权限：`USER / ADMIN`

提交规则指令或可解析文本的来源材料进行后台编译；普通会话提交不会触发规则编译。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `to` | Body | string | 是 | — | 当前用户的规则根目录 `viking://~/memories/rules` |
| `instruction` | Body | string | 条件必填 | `null` | 规则正文或明确生命周期指令（≤ 64,000 字符；`from` 为空时去空白后不可为空） |
| `from` | Body | array | 条件必填 | `[]` | 最多 16 个可解析文本来源（`"viking://resources/standards"`、`{"resource_uri": ...}`、`{"path": ...}` 或 `{"temp_file_id": ..., "source_name": ...}`）；与 `instruction` 至少提供一项 |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/compile \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"to":"viking://~/memories/rules","instruction": "删除文件前必须征求确认。", "from": []}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "task_id": "rul_01j9x",
    "task_type": "rule_compile",
    "status": "pending",
    "resource_id": "viking://user/alice/memories/rules",
    "result": null,
    "error": null
  }
}
```

**返回字段**：返回 HTTP `202 Accepted` 与 `rul_` 后台任务记录。轮询 `GET /api/v1/tasks/{task_id}`（[后台任务 API](system-and-ops.md)）至 `completed`（并显式处理 `failed`/`cancelled`），若存在 `result.write_result.task_id` 须等其索引完成后再搜索。常见错误：结构或长度非法及多余字段返回 `400 INVALID_ARGUMENT`；后台失败记录在 `task.error`（`RULE_COMPILE_FAILED`）。
**SDK**：Python `client.rule_compile(instruction=..., options=...)` · TypeScript — · Go —

### 检索适用规则

`POST /api/v1/rules/search` · 权限：`USER / ADMIN`

语义召回 Scenario 并过滤无关场景，返回命中的 active Rule 完整存储正文。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `task_context` | Body | string | 是 | — | 非空任务目标、对象、计划动作与已知事实（1–64,000 字符） |
| `rule_probability_threshold` | Body | float | 否 | `0.65` | 闭区间 `[0, 1]` 适用概率阈值 |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/rules/search \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"task_context": "从工作区删除一个生成的文件。", "rule_probability_threshold": 0.65}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "rules": [
      {"atomic_id": "confirm-delete", "revision": 1, "scenario_id": "file-deletion", "probability": 0.92, "uri": "viking://user/alice/memories/rules/file-deletion/confirm-delete.md", "content": "# 删除文件前确认\n\n删除文件前必须征求确认。"}
    ],
    "scenarios": ["file-deletion"],
    "rendered": "# Applicable OpenViking Rules\n...",
    "delivery": {"complete": true, "rule_count": 1, "rendered_chars": 214},
    "scenario_selection": null
  }
}
```

**返回字段**：`rules[]`（`atomic_id`、`revision`、`scenario_id`、`probability`、`uri` 与完整 `content`）、`scenarios[]`、`rendered`、`delivery`（`complete`、`rule_count`、`rendered_chars`）、`scenario_selection` 及可选 `judge`/`warning`。常见错误：空白/超长 `task_context`、阈值越界或多余字段返回 `400 INVALID_ARGUMENT`。
**SDK**：Python `client.rule_search(task_context, options=...)` · TypeScript — · Go —

## Agent 进化

查询范围限于当前认证用户命名空间内的 Experience 与 Trajectory。关联前提：客户端须通过 `POST /api/v1/sessions/{session_id}/messages` 记录一次成功的 OpenViking `read`，且该会话提交成功提取出 Trajectory（自动召回或 hook 注入不计为显式读取；读取仅建立关联，不证明因果关系）。

### 查询 Experience 应用轨迹

`GET /api/v1/agent-evolution/experiences/trajectories?experience_uri={experience_uri}` · 权限：`USER / ADMIN`

分页列出由显式读取过指定 Experience 的会话提交所产出的 Trajectory。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `experience_uri` | Query | string | 是 | — | 当前用户命名空间内的 Experience 文件 URI（接受个人目录别名 `viking://~/memories/experiences/...`） |
| `limit` | Query | int | 否 | `50` | 单页数量（`1`–`1000`） |
| `offset` | Query | int | 否 | `0` | 从零开始的结果偏移量（`>= 0`） |
| `start_date` | Query | string | 否 | `null` | Trajectory 创建日期下界，闭区间（UTC `YYYY-MM-DD`） |
| `end_date` | Query | string | 否 | `null` | Trajectory 创建日期上界，闭区间（UTC `YYYY-MM-DD`） |

**请求示例**

```bash
curl "http://localhost:1933/api/v1/agent-evolution/experiences/trajectories?experience_uri=viking://user/default/memories/experiences/exchange.md&limit=50&offset=0&start_date=2026-08-01&end_date=2026-08-10" \
  -H "X-API-Key: your-key"
```

**返回示例**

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

**返回字段**：`items[]` 仅返回索引中实际存在的字段（`uri`、`name`、`description`、`created_at`、`updated_at`）；`total` 统计关联 Trajectory 数量（非 `read` 次数）；`has_more` 指示是否存在下一页。常见错误：`400 INVALID_URI` / `INVALID_ARGUMENT`、`403 PERMISSION_DENIED`。
**SDK**：仅 HTTP（无 Python / TypeScript / Go 封装）

### 查询 Experience 结果分布

`GET /api/v1/agent-evolution/experiences/outcomes?experience_uri={experience_uri}` · 权限：`USER / ADMIN`

通过精确标量标签聚合统计关联 Trajectory 在五种结果分桶下的数量（无需逐个读取 Trajectory 文件）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `experience_uri` | Query | string | 是 | — | 当前用户命名空间内的 Experience 文件 URI |
| `start_date` | Query | string | 否 | `null` | Trajectory 创建日期下界，闭区间（UTC `YYYY-MM-DD`） |
| `end_date` | Query | string | 否 | `null` | Trajectory 创建日期上界，闭区间（UTC `YYYY-MM-DD`） |

**请求示例**

```bash
curl "http://localhost:1933/api/v1/agent-evolution/experiences/outcomes?experience_uri=viking://user/default/memories/experiences/exchange.md&start_date=2026-08-01&end_date=2026-08-10" \
  -H "X-API-Key: your-key"
```

**返回示例**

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

**返回字段**：`outcome_distribution[]` 固定返回全部五个分桶（`success`、`failure`、`partial`、`unknown`、`unfinished`）。旧版创建且尚未重新索引的 Trajectory 不含 outcome 标签，不计入统计。常见错误：`400 INVALID_URI` / `INVALID_ARGUMENT`、`403 PERMISSION_DENIED`。
**SDK**：仅 HTTP（无 Python / TypeScript / Go 封装）

### 查询 Experience 使用次数

`GET /api/v1/agent-evolution/experiences/usage?experience_uri={experience_uri}` · 权限：`USER / ADMIN`

统计指定 Experience 的自动召回与 hook 注入事件。使用次数包含未发生显式 `read` 的自动服务行为，与上面的应用 Trajectory 数量相互独立。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `experience_uri` | Query | string | 是 | — | 当前用户命名空间内的 Experience 文件 URI |
| `start_date` | Query | string | 否 | `null` | 使用事件日期下界，闭区间（UTC `YYYY-MM-DD`） |
| `end_date` | Query | string | 否 | `null` | 使用事件日期上界，闭区间（UTC `YYYY-MM-DD`） |

**请求示例**

```bash
curl "http://localhost:1933/api/v1/agent-evolution/experiences/usage?experience_uri=viking://user/default/memories/experiences/exchange.md&start_date=2026-08-01&end_date=2026-08-10" \
  -H "X-API-Key: your-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "experience_uri": "viking://user/default/memories/experiences/exchange.md",
    "available": true,
    "recall_count": 7,
    "inject_count": 2
  }
}
```

**返回字段**：未配置 Usage/Audit 存储时，`available` 为 `false`，`recall_count` 与 `inject_count` 均为 `0`（表示服务端未持久化使用事件，不代表 Experience 从未被使用）。常见错误：`400 INVALID_URI` / `INVALID_ARGUMENT`、`403 PERMISSION_DENIED`。
**SDK**：仅 HTTP（无 Python / TypeScript / Go 封装）

## 相关文档

- [会话 API](sessions.md)
- [检索 API](retrieval.md)
- [规则 API（Beta）](rules.md)
- [内容 API](content.md)
- [管理 API](admin.md)
- [记忆与会话指南](../../features/memory-and-sessions.md)
