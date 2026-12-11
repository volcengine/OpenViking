---
description: 编译与检索上下文规则（Beta）的 HTTP API 参考。
status: beta
---

# 规则 API（Beta）

本页提供将强约束编译为持久 Rule 及按任务上下文召回适用规则的 HTTP 与 Python HTTP SDK 契约。当前无专用 CLI、TypeScript SDK 或 Go SDK 方法。所有操作作用于当前认证用户的规则库 `viking://user/<user_id>/memories/rules/`，遵循[标准响应格式](overview.md)。

## 端点总览

| 方法 | 路径 | 状态码 | 用途 |
|------|------|--------|------|
| POST | `/api/v1/rules/compile` | `202 Accepted` | 提交规则文本或来源材料进行后台编译 |
| POST | `/api/v1/rules/search` | `200 OK` | 按任务上下文召回适用的 active 规则 |

## POST /api/v1/rules/compile

提交规则指令或来源材料以在后台编译。需要可用的 Compiler 模型（默认复用服务端 VLM，可通过 `rules.compiler` 覆盖）。普通会话提交不会触发规则编译。

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| `instruction` | string | 条件必填 | `null` | 规则正文或明确变更指令（≤ 64,000 字符；无 `sources` 时去空白后不可为空） |
| `sources` | array | 条件必填 | `[]` | 最多 16 个来源（与 `instruction` 至少提供一项；Python SDK 传在 `options["sources"]`） |

HTTP 来源支持以下三种形式（Python SDK 另支持直接传入 `viking://`、URL 或本地文件/目录路径字符串）：

- 已有资源：`{"resource_uri": "viking://resources/standards"}`
- 新远程来源：`{"path": "https://example.com/standards.md"}`（字段见[资源与 Watch API](resources.md)）
- 新本地来源：`{"temp_file_id": "upload-id", "source_name": "standards.md"}`（目录须先打包为 ZIP 上传）

编译器仅在 `active` 与 `paused` 规则中规划变更（无按 ID 直接操作或恢复 archived 规则的公开接口）：`NEW`、`UPDATE`、`REPLACE`（归档旧规则）、`NOOP`、`UNCERTAIN`/`REJECT`、`PAUSE`、`RESTORE`、`ARCHIVE`（须在 `instruction` 中明确授权）。

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/rules/compile \
  -H "X-API-Key: your-key" -H "Content-Type: application/json" \
  -d '{"instruction":"仓库声明开源时，必须提供完整的项目许可证文本。"}'
```

**Python SDK (HTTP)**

```python
submitted = client.rule_compile(
    instruction="仓库声明开源时，必须提供完整的项目许可证文本。",
)
while True:
    task = client.get_task(submitted["task_id"])
    if task["status"] in {"completed", "failed", "cancelled"}:
        break
    time.sleep(2)
```

**响应（`202 Accepted` → 轮询 `/api/v1/tasks/{task_id}`）**

```json
{
  "status": "ok",
  "result": {
    "task_id": "rule_compile_example",
    "task_type": "rule_compile",
    "status": "completed",
    "result": {
      "rules_root": "viking://user/alice/memories/rules",
      "source_uris": [],
      "plan_reason": "创建项目许可证要求。",
      "batch_count": 1,
      "operations": [{"operation": "NEW", "atomic_id": "project-license", "uri": "viking://user/alice/memories/rules/repository-license/project-license.md"}],
      "written_uris": ["viking://user/alice/memories/rules/repository-license/abstract.md", "viking://user/alice/memories/rules/repository-license/project-license.md"],
      "write_result": {"task_id": "write_example"}
    },
    "error": null
  }
}
```

通过[后台任务 API](system-and-ops.md)轮询至 `completed`，若存在 `write_result.task_id` 须等其索引完成后再搜索。请求结构或长度非法返回 HTTP `422`；后台编译失败记录在 `task.error`，错误码为 `RULE_COMPILE_FAILED`。

## POST /api/v1/rules/search

先语义召回 Scenario 并过滤无关场景，再返回命中的 active Rule 完整正文。须待编译及索引任务完成后以同一用户身份查询。公开接口不提供 `limit`、`scenario_limit` 或 `target_uri`。

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| `task_context` | string | 是 | — | 非空任务目标、对象、计划动作与已知事实（≤ 64,000 字符） |
| `rule_probability_threshold` | number | 否 | `0.65` | 闭区间 `[0, 1]` 命中阈值（Python SDK 传在 `options`） |

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/rules/search \
  -H "X-API-Key: your-key" -H "Content-Type: application/json" \
  -d '{"task_context":"核查仓库许可证：README 声明开源，下一步检查 LICENSE 正文。","rule_probability_threshold":0.65}'
```

**Python SDK (HTTP)**

```python
result = client.rule_search(
    task_context="核查仓库许可证：README 声明开源，下一步检查 LICENSE 正文。",
    options={"rule_probability_threshold": 0.65},
)
```

**响应字段（`200 OK`）**

| 字段 | 类型 | 说明 |
|------|------|------|
| `rules` | array | 命中规则：`atomic_id`、`revision`、`scenario_id`、`probability`、`uri` 及完整存储 Markdown `content` |
| `scenarios` | array | 进入规则加载阶段的 Scenario ID 列表 |
| `rendered` | string | 供 Agent 使用的应用步骤与完整规则块（零命中时仍返回） |
| `delivery` | object | `{complete, rule_count, rendered_chars}`；`complete: true` 仅表示未截断，不代表全库召回 |
| `scenario_selection` | object\|null | Scenario 筛选信息与告警 |
| `judge` / `warning` | string | 可选；`jev_noul` 或 `pass`（Jev 未配置或失败时放行候选，返回 `probability: 1.0` 及 `warning`） |

```json
{
  "status": "ok",
  "result": {
    "rules": [],
    "scenarios": [],
    "rendered": "# Applicable OpenViking Rules\n...\nMatched 0 active Rule(s).",
    "scenario_selection": null,
    "delivery": {"complete": true, "rule_count": 0, "rendered_chars": 730}
  }
}
```

空结果不构成合规结论。空白/超长文本、阈值越界或多余字段返回 HTTP `422`。请显式处理接口读取错误，切勿视作无规则。

## 相关文档

- [规则指南（Beta）](../../guides/features/rules.md)
- [系统状态、任务与可观测 API](system-and-ops.md)
- [服务端配置](../config/server.md)
- [HTTP API 与 SDK 约定](overview.md)
