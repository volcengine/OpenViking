---
description: 编译与检索上下文规则（Beta）的 HTTP API 参考。
status: beta
---

# 规则 API（Beta）

本页提供将强约束编译为持久 Rule 及按任务上下文召回适用 active 规则的 HTTP 与 Python HTTP SDK 契约。[CLI](../cli/ov.md#ov-compile) 支持规则编译，TypeScript 与 Go SDK 暂无专用规则方法。所有操作作用于当前认证用户的规则库 `viking://user/<user_id>/memories/rules/`，遵循[标准响应格式](overview.md)。

## 端点总览

| 方法 | 路径 | 状态码 | 用途 |
|---|---|---|---|
| `POST` | `/api/v1/compile` | `202 Accepted` | 提交规则指令或文本来源进行后台编译 |
| `POST` | `/api/v1/rules/search` | `200 OK` | 按任务上下文召回适用的 active 规则 |

## 规则接口

### 编译规则

`POST /api/v1/compile` · 权限：`USER / ADMIN`

提交异步规则编译任务（`202 Accepted`），从指令或来源材料中提炼强约束并在当前用户的 `active` 与 `paused` 规则集合上规划变更。需要可用的 Compiler 模型（默认复用服务端 VLM，可通过 `rules.compiler` 覆盖）；普通会话提交不会触发编译。

将 `to` 设为当前用户的规则根目录（`viking://~/memories/rules` 或 `viking://user/<user_id>/memories/rules`），不传 `skill`、`args` 和 `compile_name`。每次受理都会创建独立任务。携带 `Idempotency-Key` 时返回 HTTP 400（`INVALID_ARGUMENT`），不创建任务。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `to` | Body | string | 是 | — | 当前用户的规则根目录 `viking://~/memories/rules` |
| `instruction` | Body | `string \| null` | 条件必填 | `null` | 规则正文或明确变更指令（≤ 64,000 字符；无 `from` 时去空白后不可为空） |
| `from` | Body | `array` | 条件必填 | `[]` | 最多 16 个可解析文本来源（与 `instruction` 至少提供一项；拒绝多模态媒体；Python SDK 支持在 `options["sources"]` 传入 `viking://`、URL 或本地路径字符串） |

HTTP `from[]` 每项采用以下三种形式之一：
- 已有资源：`"viking://resources/standards"` 或 `{"resource_uri": "viking://resources/standards"}`
- 新远程来源：`{"path": "https://example.com/standards.md"}`（字段见[资源与 Watch API](resources.md)）
- 新本地来源：`{"temp_file_id": "upload-id", "source_name": "standards.md"}`（先调用 `POST /api/v1/resources/temp_upload` 上传，目录须先打包为 ZIP）

编译器规划的变更操作（无按 ID 直接修改或恢复 archived 规则的公开接口）：`NEW`、`UPDATE`、`REPLACE`（归档旧规则）、`NOOP`、`UNCERTAIN`/`REJECT`、`PAUSE`、`RESTORE` 与 `ARCHIVE`（须在 `instruction` 中明确授权）。

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/compile \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"to":"viking://~/memories/rules","instruction":"仓库声明开源时，必须提供完整的项目许可证文本。"}'
```

**返回示例**（`202 Accepted`）

```json
{
  "status": "ok",
  "result": {
    "task_id": "rule_compile_example",
    "task_type": "rule_compile",
    "status": "pending",
    "resource_id": "viking://user/alice/memories/rules",
    "stage": "queued",
    "result": null,
    "error": null
  }
}
```

轮询 `GET /api/v1/tasks/{task_id}`（见[系统与任务 API](system-and-ops.md)）直至 `result.status` 变为 `"completed"`（并处理 `"failed"`/`"cancelled"`），若存在 `write_result.task_id` 须待其索引完成后再搜索：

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
      "operations": [
        {
          "operation": "NEW",
          "atomic_id": "project-license",
          "uri": "viking://user/alice/memories/rules/repository-license/project-license.md"
        }
      ],
      "written_uris": [
        "viking://user/alice/memories/rules/repository-license/abstract.md",
        "viking://user/alice/memories/rules/repository-license/project-license.md"
      ],
      "write_result": {"task_id": "write_example"}
    },
    "error": null
  }
}
```

**返回字段说明**：初始返回后台任务记录（`task_id`、`task_type`、`status`、`resource_id`、`stage`）。完成后的 `task.result` 包含 `rules_root`、`source_uris`、`plan_reason`、`batch_count`、`operations[]`、`written_uris[]`、`write_result` 与 `corrections`。Rule 只接受与输入完全一致的引文。`corrections` 记录每次编译器调用（`model_calls`；`attempts[]` 含 `batch`、`attempt`、`mode`、`seconds`、`response_chars`、`problems[]`（含 `index`/`rule`/`kind`），未返回答案的调用还含 `error_type`）以及每次应用的引文纠正（`corrected_quotes[]` 含 `batch`、`attempt`、`index`、`rule`、`field`、`original`、`used`）。`mode` 为 `full` 表示请求完整计划，为 `quotes` 表示仅请求纠正引文。编译失败时，`task.result` 也包含 `corrections`。常见错误：`400 INVALID_ARGUMENT`（缺少输入、超长文本、未知字段、多模态媒体来源）；后台失败记录在 `task.error`，错误码为 `RULE_COMPILE_FAILED`。
**SDK**：Python `client.rule_compile(instruction=..., options={"sources": ...})` · TypeScript 暂不支持 · Go 暂不支持

### 检索适用规则

`POST /api/v1/rules/search` · 权限：`USER / ADMIN`

先语义召回 Scenario 并过滤无关场景，再返回命中的 active Rule 完整正文（`200 OK`）。须待编译及索引任务完成后以同一用户身份查询；公开接口不提供 `limit`、`scenario_limit` 或 `target_uri`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `task_context` | Body | `string` | 是 | — | 非空任务目标、对象、计划动作与已知事实（≤ 64,000 字符） |
| `rule_probability_threshold` | Body | `number` | 否 | `0.65` | 闭区间 `[0, 1]` 命中阈值（Python SDK 传在 `options`） |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/rules/search \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"task_context":"核查仓库许可证：README 声明开源，下一步检查 LICENSE 正文。","rule_probability_threshold":0.65}'
```

**返回示例**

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

**返回字段说明**：`rules[]`（`atomic_id`、`revision`、`scenario_id`、`probability`、`uri` 及完整存储 Markdown `content`）、`scenarios[]`（进入规则加载阶段的 Scenario ID 列表）、`rendered`（供 Agent 使用的应用步骤与完整规则块，零命中时仍返回）、`delivery`（`complete`、`rule_count`、`rendered_chars`；`complete: true` 仅表示未截断，不代表全库召回）、`scenario_selection`（`object | null`），以及可选 `judge`（`"jev_noul"` 或 `"pass"`）与 `warning`（Jev 未配置或失败时放行候选并返回 `probability: 1.0` 与 `warning`）。空结果不构成合规结论；请显式处理读取或请求错误，切勿视作无规则。常见错误：`400 INVALID_ARGUMENT`（空白或超长文本、阈值越界、多余字段）。
**SDK**：Python `client.rule_search(task_context, options={"rule_probability_threshold": ...})` · TypeScript 暂不支持 · Go 暂不支持

## 相关文档

- [规则指南（Beta）](../../features/rules.md)
- [系统状态、任务与可观测 API](system-and-ops.md)
- [服务端配置](../config/server.md)
- [HTTP API 与 SDK 约定](overview.md)
