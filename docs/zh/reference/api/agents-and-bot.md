---
description: 上下文编译（Compile）、Agent Runtime 执行协议与 VikingBot 代理的 HTTP API 参考。
---

# Agent Runtime 与 VikingBot API

本页提供上下文编译（`/api/v1/compile/*`）、已停用旧代理路由（`/bot/v1/compile*`）、外部 Agent Runtime 执行协议（`/runtime/v1/*`）以及 VikingBot 代理（`/bot/v1/*`）的 HTTP 接口契约。认证请求头和标准响应格式见 [HTTP API 与 SDK 约定](overview.md)。

## 端点总览

| 模块 | 路径前缀 | 端点 |
|---|---|---|
| [Compile API](#compile-api) | `/api/v1/compile/*` | [`POST` 创建配置](#创建-compile-配置) · [`POST` 触发运行](#触发-compile-运行) · [`GET` 查询配置](#查询-compile-配置) · [`POST` 更新配置](#更新-compile-配置) · [`GET` 列出配置](#列出-compile-配置) · [`GET` 运行记录](#列出-compile-运行记录) · [`GET` 单次运行](#查询单次-compile-运行) · [`GET` 运行产物](#列出运行产物文件) · [`GET` 可用性](#检查-compile-可用性) · [`GET` 幂等键找回](#按幂等键找回任务) · [`POST` 路由向量](#生成-compile-路由向量) |
| [已停用 Compile 旧代理路由](#已停用-compile-旧代理路由) | `/bot/v1/compile*` | [`POST` 旧版创建](#已停用-旧版创建-compile) · [`GET` 旧版查询](#已停用-旧版查询-compile-任务) · [`POST` 旧版取消](#已停用-旧版取消-compile-任务) |
| [Agent Runtime 执行协议](#agent-runtime-执行协议) | `/runtime/v1/tasks/*` | [`POST` 创建任务](#创建-runtime-执行任务) · [`POST` 任务状态](#查询-runtime-任务状态) · [`POST` 取消任务](#取消-runtime-任务) · [`POST` 归档任务](#归档-runtime-任务) |
| [VikingBot 代理 API](#vikingbot-代理-api) | `/bot/v1/*` | [`GET` 健康检查](#bot-健康检查) · [`POST` 发送消息](#发送对话消息) · [`POST` 流式对话](#流式对话-sse) · [`POST` 提交反馈](#提交回复反馈) · [`POST` 中断会话](#中断-bot-会话) · [`POST` 追加输入](#向活跃会话追加输入) |

## Compile API

OpenViking 负责 Compile 配置、快照、回滚恢复与任务生命周期管理；配置好的 Agent Runtime 负责执行解析后的计划。

- **命名规则**：`compile_name` 仅允许汉字、ASCII 字母、数字、`_`、`-`（区分大小写，同账号同用户内唯一，不可由 `-` 开头，纯 ASCII ≤ 64 字符 / 含汉字 ≤ 32 字符；空格转 `_`；创建后不可改名）。受理后的执行返回带 `cmp_` 前缀的 `task_id`。
- **目录约束**：普通 Compile 要求每个 `from`（1–100 个去重目录）与 `to` 互不重叠且不互为祖先/后代，拒绝 `to` 的任何严格祖先或后代带有 `compile_target=true`（`to` 自身可复用），且禁止将 `viking://user/{user_id}/memories/experiences` 及其子目录作为 `to`。不传 `from` 的 `skill="memory"` 就地整理模式不受上述约束。

### 创建 Compile 配置

`POST /api/v1/compile/create` · 权限：`已认证用户`

保存命名 Compile 配置（含可选定时计划）并在需要时创建 `to` 目录，不启动执行。同用户重名返回冲突错误。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `compile_name` | Body | string | 是 | `—` | 唯一配置名（空格转 `_`，创建后不可改名） |
| `from` | Body | string[] | 是 | `—` | 1–100 个去重可读源目录 URI |
| `to` | Body | string | 是 | `—` | 可写且与 `from` 不重叠的输出目录 URI |
| `skill` | Body | string | 是 | `—` | 可读 Skill 目录或 `SKILL.md` URI |
| `instruction` | Body | string \| null | 否 | `null` | 补充提示指令（`null` 使用 Skill 默认行为） |
| `args` | Body | object | 否 | `null` | Runtime 参数；`owner_user_id` 仅 GLOBAL 可用（普通用户报 `403`）；`auto_update` / `update_schedule`（`frequency`：`"daily"`\|`"weekly"`\|`"hourly"`，时间和星期均按 UTC 计算，`hourly` 必填 `interval_hours` 1–23，可选 `weekday` 1–7、`hour` 0–23、`minute` 0–59）需开启 `compile_api.scheduler_enabled=true` 与 Redis CacheRuntime |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/compile/create \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "compile_name": "research-summary",
    "from": ["viking://resources/research"],
    "to": "viking://resources/research-wiki",
    "skill": "viking://agent/skills/llm-wiki",
    "instruction": "将证据整理为结构化知识库。",
    "args": {
      "auto_update": true,
      "update_schedule": {"frequency": "daily", "hour": 10, "minute": 0}
    }
  }'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "compile_name": "research-summary"
  }
}
```

**返回字段**：返回 `200 OK` 及规范化后的 `result.compile_name`。调度字段与 Runtime `args` 分开存储。`daily` / `weekly` 仅传 `frequency` 时，服务端会在 UTC `00:00`–`03:59` 内分配一个固定的触发时间。`hourly` 通过 `interval_hours`（1–23）指定小时间隔，省略 `minute` 时服务端随机分配一个固定分钟（0–59）。
**SDK**：Python `client.create_compile_task(from_uris, to, skill, compile_name=..., options=...)` · TypeScript `client.createCompileTask(input)` · Go `client.CreateCompileTask(ctx, compileName, input)`

### 触发 Compile 运行

`POST /api/v1/compile` · 权限：`已认证用户`

按已保存的 `compile_name` 异步入队一次 Compile 运行（`202 Accepted`，推荐），或执行已弃用的一次性全量编译（`from`、`to`、`skill` 及可选 `instruction`/`args`，返回 RFC 9745 `Deprecation` 与 `Link` 响应头，不影响已有配置）。也支持不传 `from` 的 `skill="memory"` 就地整理模式。提交后通过 `GET /api/v1/tasks/{task_id}` 轮询状态。

[规则编译](rules.md)要求 `to` 为 `viking://~/memories/rules`，至少提供 `instruction` 或 `from` 中的一项，不传 `skill`、`args` 和 `compile_name`。携带 `Idempotency-Key` 时返回 HTTP 400（`INVALID_ARGUMENT`），不创建任务。规则任务不支持通过 `/api/v1/compile/submissions/{key}` 找回。使用 `GET /api/v1/tasks/{task_id}` 查询状态，使用 `POST /api/v1/tasks/{task_id}/cancel` 申请取消。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `Idempotency-Key` | Header | string | 否 | `null` | 规则编译不支持。其他模式使用 16–128 字符 `[A-Za-z0-9:._-]`，用于幂等重试及 `/submissions/{key}` 找回（参数不一致报 `409`） |
| `X-Request-Id` | Header | string | 否 | `null` | 请求链路 ID，透传给 Runtime 的 `X-Tt-Logid` |
| `compile_name` | Body | string | 条件必填 | `null` | 已保存配置名（仅可与可选 `args` 同传） |
| `from` / `to` / `skill` / `instruction` | Body | array / string | 条件必填 | `null` | [规则编译参数](rules.md)或已弃用的一次性全量输入（不可与 `compile_name` 混用） |
| `args` | Body | object | 否 | `null` | 按名称运行时支持 `is_full_mode`（仅布尔值 `true` 强制本次全量编译）、`session-id`（续接本地会话）、`loop_turn`（每个编译 worker 的轮数上限 `max(150, loop_turn)`）及仅限 GLOBAL 角色使用的 `owner_user_id`。不支持调度字段与服务端内部键（`mode`、`last_compile_time`、`changes`）。 |

`args.is_full_mode` 仅用于按名称运行。传入非布尔值（包括 `null`）或在创建配置、更新配置、一次性编译时传入该字段，均返回 `400 INVALID_ARGUMENT`。传入 `false` 与省略该字段等效。

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/compile \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -H "Idempotency-Key: studio-compile-001" \
  -d '{"compile_name": "research-summary"}'
```

**强制本次全量编译**

```json
{
  "compile_name": "research-summary",
  "args": {
    "is_full_mode": true
  }
}
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "task_id": "cmp_0123456789abcdef",
    "task_type": "compile",
    "status": "pending",
    "stage": "queued",
    "resource_id": "viking://resources/research-wiki"
  }
}
```

**返回字段**：返回 `202 Accepted` 及 `TaskRecord`（`task_id` 以 `cmp_` 开头）。缺失源目录会在建任务前返回 `404 NOT_FOUND`（`details.type="compile source directory"`）。
**SDK**：Python `client.compile(from_uris=..., to=..., skill=..., compile_name=..., options=...)` · TypeScript `client.compile(input)` · Go `client.Compile(ctx, request)`

### 查询 Compile 配置

`GET /api/v1/compile/config?compile_name={compile_name}` · 权限：`已认证用户`

查询已保存 Compile 配置的公开输入、定时计划及 Unix 秒级创建与执行时间戳（不返回私有 `args` 与执行凭据）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `compile_name` | Query | string | 是 | `—` | 已保存的配置名 |

**请求示例**

```bash
curl "http://localhost:1933/api/v1/compile/config?compile_name=research-summary" \
  -H "X-API-Key: your-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "compile_name": "research-summary",
    "from": ["viking://resources/research"],
    "to": "viking://resources/research-wiki",
    "skill": "viking://agent/skills/llm-wiki",
    "instruction": "将证据整理为结构化知识库。",
    "args": {},
    "auto_update": true,
    "update_schedule": {
      "frequency": "daily",
      "hour": 10,
      "minute": 0
    },
    "task_first_create_time": 1770000000.0,
    "last_run_time": 1770003600.0,
    "last_task_id": "cmp_0123456789abcdef",
    "last_task_status": "completed",
    "last_triggered_slot": null,
    "next_triggered_slot": "2026-08-02T10:00:00+00:00"
  }
}
```

**返回字段**：`task_first_create_time` 创建后不变；`last_run_time` 记录最近一次受理运行时间；`last_task_id` 和 `last_task_status` 分别记录最近一次受理的任务 ID 和运行状态（取值为 `queued` / `running` / `committing` / `completed` / `failed` / `cancelled`，尚未运行或存量配置未记录时，对应字段返回 `null`）；`last_triggered_slot` / `next_triggered_slot` 分别表示上次和下次计划触发时间，均以 UTC 返回（停用时 `next_triggered_slot` 为 `null`）。配置不存在返回 `404 NOT_FOUND`。
**SDK**：仅 HTTP。

### 更新 Compile 配置

`POST /api/v1/compile/config/update` · 权限：`配置所属用户或已保存执行者`

替换已有配置的可变字段，不触发运行，也不重置 `task_first_create_time`、`last_run_time`、`last_task_id` 和 `last_task_status`。`from`、`to`、`skill` 均未变时不重检目录权限。

**增量基线**

- 编辑或切换 Skill、修改 `instruction` 或 `args.model_name` 均保留增量基线。
- 修改输出目录 `to` 会清空增量基线，下次执行全量编译。新旧 `to` 不可互为祖先或后代。
- 如需按新配置重新处理全部来源，按名称运行时传入 `args.is_full_mode=true`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `compile_name` | Body | string | 是 | `—` | 已有配置名 |
| `from` | Body | string[] | 是 | `—` | 1–100 个去重源目录 URI |
| `skill` | Body | string | 是 | `—` | Skill 目录或 `SKILL.md` URI |
| `auto_update` | Body | boolean | 是 | `—` | 顶层定时自动更新开关 |
| `to` | Body | string \| null | 否 | 原 `to` | 新输出目录（省略或 `null` 保留原值） |
| `instruction` | Body | string \| null | 否 | `null` | 替换已保存指令 |
| `args` | Body | object \| null | 否 | `null` | Runtime 参数（勿放 `auto_update`/`update_schedule`；子树未变时保留已加密私有字段） |
| `update_schedule` | Body | object \| null | 重新开启自动更新时必填 | 原计划 | 顶层定时计划，按 UTC 计算（`frequency`，`hourly` 必填 `interval_hours`，可选 `weekday`、`hour`、`minute`） |
| `expected_revision` | Body | string \| null | 否 | `null` | 传入配置的 `revision` 用于并发冲突校验；若执行输入或调度配置已变更则返回 `409` 且不修改原配置（省略则跳过校验） |
| `updated_by` | Body | string \| null | 否 | 调用方 `user_id` | 变更操作人 ID（≤ 255 Unicode 字符） |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/compile/config/update \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "compile_name": "research-summary",
    "from": ["viking://resources/research"],
    "skill": "viking://agent/skills/llm-wiki",
    "auto_update": false
  }'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "compile_name": "research-summary",
    "from": ["viking://resources/research"],
    "to": "viking://resources/research-wiki",
    "skill": "viking://agent/skills/llm-wiki",
    "instruction": null,
    "args": {},
    "auto_update": false,
    "update_schedule": {
      "frequency": "daily",
      "hour": 10,
      "minute": 0
    },
    "task_first_create_time": 1770000000.0,
    "last_run_time": 1770003600.0,
    "last_task_id": "cmp_0123456789abcdef",
    "last_task_status": "completed",
    "last_triggered_slot": null,
    "next_triggered_slot": null
  }
}
```

**返回字段**：更新后的公开配置对象。非所属用户且非已保存执行者调用返回 `403 PERMISSION_DENIED`。
**SDK**：仅 HTTP。

### 列出 Compile 配置

`GET /api/v1/compile/configs` · 权限：`已认证用户（scope=account 需 ADMIN）`

分页列出可见的 Compile 配置。分页边界按 `compile_name` 排序，每页内按 `last_run_time` 降序排列（`null` 在后）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `scope` | Query | string | 否 | `"user"` | `"user"`（本人配置）或 `"account"`（全账号配置，仅 `ADMIN`） |
| `compile_name` | Query | string | 否 | `null` | 按配置名精确过滤 |
| `limit` | Query | integer | 否 | `20` | 每页最大条数（`1`–`100`） |
| `cursor` | Query | string | 否 | `null` | 上一页返回的 `next_cursor` |

**请求示例**

```bash
curl "http://localhost:1933/api/v1/compile/configs?scope=user&limit=20" \
  -H "X-API-Key: your-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "configs": [
      {
        "compile_name": "research-summary",
        "from": ["viking://resources/research"],
        "to": "viking://resources/research-wiki",
        "skill": "viking://agent/skills/llm-wiki",
        "instruction": null,
        "args": {},
        "auto_update": true,
        "update_schedule": {
          "frequency": "daily",
          "hour": 10,
          "minute": 0
        },
        "task_first_create_time": 1770000000.0,
        "last_run_time": 1770003600.0,
        "last_task_id": "cmp_0123456789abcdef",
        "last_task_status": "completed",
        "last_triggered_slot": null,
        "next_triggered_slot": "2026-08-02T10:00:00+00:00",
        "owner_user_id": "alice",
        "executor_user_id": "alice",
        "updated_by": "alice"
      }
    ],
    "next_cursor": null
  }
}
```

**返回字段**：`result.configs`（每项额外含 `owner_user_id`、`executor_user_id`、`updated_by`）与 `result.next_cursor`（末页为 `null`）。
**SDK**：仅 HTTP。

### 列出 Compile 运行记录

`GET /api/v1/compile/runs?compile_name={compile_name}` · 权限：`已认证用户`

按 `created_at` 与 `task_id` 倒序列出当前用户下指定配置的冻结运行记录。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `compile_name` | Query | string | 是 | `—` | 已保存的配置名 |
| `limit` | Query | integer | 否 | `20` | 每页最大条数（`1`–`100`） |
| `cursor` | Query | string | 否 | `null` | 上一页返回的 `next_cursor`（`task_id`） |

**请求示例**

```bash
curl "http://localhost:1933/api/v1/compile/runs?compile_name=research-summary&limit=20" \
  -H "X-API-Key: your-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "runs": [
      {
        "task_id": "cmp_0123456789abcdef",
        "actor": "alice",
        "status": "completed",
        "created_at": 1770003600.0,
        "started_at": 1770003602.0,
        "finished_at": 1770003660.0,
        "params": {
          "from": ["viking://resources/research"],
          "to": "viking://resources/research-wiki",
          "skill": "viking://agent/skills/llm-wiki"
        },
        "result": {
          "created": 4,
          "updated": 1,
          "deleted": 0
        },
        "error": null,
        "meta": {
          "trigger": "initial",
          "mode": "full",
          "base_snapshot": null,
          "start_snapshot": "snap_001",
          "finish_snapshot": "snap_002",
          "skill_snapshot_id": null,
          "model_id": "deepseek-v4-1-flash-261017",
          "token_usage": {
            "input_tokens": 12000,
            "output_tokens": 3000,
            "cache_read_input_tokens": 8000,
            "cache_creation_input_tokens": 2000
          }
        }
      }
    ],
    "next_cursor": null
  }
}
```

**返回字段**：`result.runs`（冻结运行记录数组）与 `result.next_cursor`（末页为 `null`）。尚无运行记录时返回空数组。
**SDK**：仅 HTTP。

### 查询单次 Compile 运行

`GET /api/v1/compile/runs/{task_id}?compile_name={compile_name}` · 权限：`已认证用户`

查询单条冻结的 Compile 运行记录，不暴露执行凭据与内部检查点。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `task_id` | Path | string | 是 | `—` | 匹配 `^cmp_[0-9a-f]+$` 的 Compile 任务 ID |
| `compile_name` | Query | string | 是 | `—` | 已保存的配置名 |

**请求示例**

```bash
curl "http://localhost:1933/api/v1/compile/runs/cmp_0123456789abcdef?compile_name=research-summary" \
  -H "X-API-Key: your-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "task_id": "cmp_0123456789abcdef",
    "actor": "alice",
    "status": "completed",
    "created_at": 1770003600.0,
    "started_at": 1770003602.0,
    "finished_at": 1770003660.0,
    "params": {
      "from": ["viking://resources/research"],
      "to": "viking://resources/research-wiki",
      "skill": "viking://agent/skills/llm-wiki"
    },
    "result": {
      "created": 0,
      "updated": 0,
      "deleted": 0,
      "completion_status": "noop"
    },
    "error": null,
    "meta": {
      "trigger": "scheduled",
      "mode": "incremental",
      "base_snapshot": "snap_002",
      "start_snapshot": "snap_002",
      "finish_snapshot": "snap_002",
      "skill_snapshot_id": null,
      "noop_reason": "no_changes"
    }
  }
}
```

**返回字段**：`meta.trigger`（`initial` / `manual` / `scheduled`）、`meta.mode`（`full` / `incremental`）、`base_snapshot`、`start_snapshot`、`finish_snapshot`、`skill_snapshot_id`（`null`，Compile 不对 Skill 建快照，历史运行保留原值）及可选 `noop_reason`（`empty_sources` / `no_changes`，同时 `result.completion_status` 为 `"noop"`）。失败或取消会将 `to` 回滚至 `start_snapshot` 且不推进基线。保留策略：按 `compile_name` 保留最近 15 天或最近 15 次完整成功运行（始终保留最新增量基线与进行中运行）；每 5 分钟清理未被引用的 Compile 自动快照（一次性任务仅回收自身创建的快照；用户手动快照永不删除）。不存在或已清理返回 `404 NOT_FOUND`。

**模型标识** 运行结束时，内核将 Runtime 最近一次返回的非空模型 ID 或接入点 ID 保存到 `meta.model_id`。失败和取消的运行也可包含此字段。未采集到标识的运行和历史记录省略该字段，`params.args` 保留请求原值。

**Token 用量**：运行记录的 `meta.token_usage` 为可选字段，记录本次运行累计的输入 Token（`input_tokens`）、输出 Token（`output_tokens`）、缓存读取 Token（`cache_read_input_tokens`）和缓存创建 Token（`cache_creation_input_tokens`）。失败或取消的运行也可能包含用量。历史记录或未采集到用量的运行可缺少该字段，模型未返回的单项统计可能为 `0`。

**SDK**：仅 HTTP。

### 列出运行产物文件

`GET /api/v1/compile/runs/{task_id}/outputs?compile_name={compile_name}` · 权限：`已认证用户`

基于本次运行的冻结快照（`start_snapshot` 与 `finish_snapshot`）推导调用方有权限读取的新增或修改产物文件。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `task_id` | Path | string | 是 | `—` | 匹配 `^cmp_[0-9a-f]+$` 的 Compile 任务 ID |
| `compile_name` | Query | string | 是 | `—` | 已保存的配置名 |
| `limit` | Query | integer | 否 | `20` | 每页最大条数（`1`–`100`） |
| `cursor` | Query | string | 否 | `null` | 上一页返回的 `next_cursor`（最后一条 `uri`） |

**请求示例**

```bash
curl "http://localhost:1933/api/v1/compile/runs/cmp_0123456789abcdef/outputs?compile_name=research-summary&limit=20" \
  -H "X-API-Key: your-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "outputs": [
      {
        "uri": "viking://resources/research-wiki/overview.md",
        "snapshot_id": "snap_002",
        "latest_snapshot_id": "snap_002",
        "change_type": "added"
      }
    ],
    "next_cursor": null
  }
}
```

**返回字段**：每项含 `uri`、`snapshot_id`（本次 `finish_snapshot`）、`latest_snapshot_id`（查询时刻该文件最新提交，无历史时为 `null`）与 `change_type`。运行记录不存在返回 `404 NOT_FOUND`。
**SDK**：仅 HTTP。

### 检查 Compile 可用性

`GET /api/v1/compile/capabilities` · 权限：`已认证用户`

检查当前认证上下文下 Compile Runtime 是否已配置且允许提交，不探测后端服务健康状态。

**请求参数**：无。

**请求示例**

```bash
curl http://localhost:1933/api/v1/compile/capabilities \
  -H "X-API-Key: your-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "configured": true,
    "can_create": true,
    "reason_code": null
  }
}
```

**返回字段**：`configured`（`boolean`）、`can_create`（`boolean`）与 `reason_code`（`null`、`"NOT_CONFIGURED"` 或 `"API_KEY_REQUIRED"`）。不可用时同样返回 `200 OK`。
**SDK**：仅 HTTP。

### 按幂等键找回任务

`GET /api/v1/compile/submissions/{key}` · 权限：`任务归属用户`

使用此前提交 `POST /api/v1/compile` 时传入的 `Idempotency-Key` 找回已受理的 `TaskRecord`，不会创建新任务。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `key` | Path | string | 是 | `—` | 幂等键（16–128 字符 `[A-Za-z0-9:._-]`） |

**请求示例**

```bash
curl http://localhost:1933/api/v1/compile/submissions/studio-compile-001 \
  -H "X-API-Key: your-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "task_id": "cmp_0123456789abcdef",
    "task_type": "compile",
    "status": "running",
    "stage": "compile: agent",
    "resource_id": "viking://resources/research-wiki"
  }
}
```

**返回字段**：返回归属当前用户的 `TaskRecord`。不存在或属他人返回 `404 NOT_FOUND`，格式非法返回 `400 INVALID_ARGUMENT` / `422`。
**SDK**：仅 HTTP。

### 生成 Compile 路由向量

`POST /api/v1/compile/embeddings` · 权限：`已认证用户`

使用当前账号的 Embedding 模型为临时 Compile 路由文本生成向量，不建立索引也不落盘。传空 `texts` 时仅返回当前模型指纹。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `target_uri` | Body | string | 是 | `—` | 调用方可读的资源或 Skill 命名空间 URI（遵循常规 ACL 校验） |
| `texts` | Body | string[] | 否 | `[]` | 最多 32 条非空文本（每条 1–1,024 字符） |
| `expected_model` | Body | string \| null | 否 | `null` | 期望模型指纹；非空且与当前模型不匹配时返回 `400 INVALID_ARGUMENT` |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/compile/embeddings \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "target_uri": "viking://resources/research",
    "texts": ["分布式共识算法概览"]
  }'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "model": "text-embedding-3-large:1024",
    "vectors": [
      [0.012, -0.034, 0.056]
    ]
  }
}
```

**返回字段**：`result.model`（当前账号生效的 Embedding 模型指纹）与 `result.vectors`（与输入等长、顺序一致的稠密浮点向量数组）。
**SDK**：仅 HTTP。

## 已停用 Compile 旧代理路由

以下 3 条旧版 `/bot/v1/compile*` 路由仅保留用于返回 `400 Bad Request` 迁移提示，请改用 `/api/v1/compile` 与[后台任务 API](system-and-ops.md)。

### 已停用：旧版创建 Compile

`POST /bot/v1/compile` · 权限：`已认证用户`

已停用旧路由，固定返回 `400 Bad Request` 并引导迁移至 `POST /api/v1/compile` 与 `GET /api/v1/tasks/{task_id}`。

**请求参数**：无。

**请求示例**

```bash
curl -X POST http://localhost:1933/bot/v1/compile \
  -H "X-API-Key: your-key"
```

**返回示例**

```json
{
  "detail": "This endpoint is no longer supported. Use POST /api/v1/compile, then poll GET /api/v1/tasks/{task_id}."
}
```

**返回字段**：固定返回 HTTP `400` 及 `detail` 提示文本。
**SDK**：已停用（请改用 `POST /api/v1/compile`）。

### 已停用：旧版查询 Compile 任务

`GET /bot/v1/compile/{task_id}` · 权限：`已认证用户`

已停用旧路由，固定返回 `400 Bad Request` 并引导迁移至 `GET /api/v1/tasks/{task_id}`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `task_id` | Path | string | 是 | `—` | 旧版任务 ID |

**请求示例**

```bash
curl http://localhost:1933/bot/v1/compile/cmp_0123456789abcdef \
  -H "X-API-Key: your-key"
```

**返回示例**

```json
{
  "detail": "This endpoint is no longer supported. Poll GET /api/v1/tasks/{task_id} instead."
}
```

**返回字段**：固定返回 HTTP `400` 及 `detail` 提示文本。
**SDK**：已停用（请改用 `GET /api/v1/tasks/{task_id}`）。

### 已停用：旧版取消 Compile 任务

`POST /bot/v1/compile/{task_id}/cancel` · 权限：`已认证用户`

已停用旧路由，固定返回 `400 Bad Request` 并引导迁移至 `POST /api/v1/tasks/{task_id}/cancel`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `task_id` | Path | string | 是 | `—` | 旧版任务 ID |

**请求示例**

```bash
curl -X POST http://localhost:1933/bot/v1/compile/cmp_0123456789abcdef/cancel \
  -H "X-API-Key: your-key"
```

**返回示例**

```json
{
  "detail": "This endpoint is no longer supported. Use POST /api/v1/tasks/{task_id}/cancel instead."
}
```

**返回字段**：固定返回 HTTP `400` 及 `detail` 提示文本。
**SDK**：已停用（请改用 `POST /api/v1/tasks/{task_id}/cancel`）。

## Agent Runtime 执行协议

由 `compile_api.base_url` 指向的外部 Agent Runtime 执行服务实现。OpenViking 调用下列端点时会透传 `X-API-Key`、`X-OpenViking-Account`、`X-OpenViking-User`、可选 `X-OpenViking-Actor-Peer` / `X-Tt-Logid`，以及配置了 `compile_api.gateway_token` 时的 `X-Gateway-Token`。

创建成功返回 HTTP `202` 和非空 `session_id`。查询、取消和归档成功返回 HTTP `200`。查询返回 `200` 仅说明请求成功，任务结果由响应体的 `status` 决定。

创建或查询超时、HTTP 状态码不符合约定、响应无效或查询得到 `failed` 时，内核停止请求执行进度，按开始快照回滚目标目录，不推进增量进度。Compile 任务失败后，Task 和运行记录在 `result.code` 中保存错误码。用户停止任务时，内核只对已知会话尝试一次取消，即使 Runtime 仍返回 `cancelling` 也继续本地回滚。

### 创建 Runtime 执行任务

`POST /runtime/v1/tasks` · 权限：`透传 X-API-Key + 可选 X-Gateway-Token`

接收 OpenViking 解析后的 Compile 执行载荷并返回 `202 Accepted` 及 Runtime `session_id`。同用户以相同 `Idempotency-Key` 重试必须幂等返回同一 `session_id`，不得重复执行。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `Idempotency-Key` | Header | string | 是 | `—` | OpenViking `task_id`（如 `cmp_0123456789abcdef`） |
| `task_type` | Body | string | 是 | `—` | 固定为 `"compile"` |
| `payload` | Body | object | 是 | `—` | 已解析的 `from`、`to`、`skill`、可选 `instruction`、Runtime `args` 与服务端执行计划（不含 `compile_name` 或调度字段） |

**请求示例**

```bash
curl -X POST "$COMPILE_API_BASE_URL/runtime/v1/tasks" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -H "Idempotency-Key: cmp_0123456789abcdef" \
  -d '{
    "task_type": "compile",
    "payload": {
      "from": ["viking://resources/research"],
      "to": "viking://resources/research-wiki",
      "skill": "viking://agent/skills/llm-wiki",
      "instruction": "将证据整理为结构化知识库。"
    }
  }'
```

**返回示例**

```json
{
  "session_id": "session-123"
}
```

**返回字段**：返回 `202 Accepted` 及 `session_id`（`string`）。不支持的 `task_type` 或非法 `payload` 应返回 `4xx` 且不创建任务。
**SDK**：服务端到 Runtime 内部协议（仅 HTTP）。

### 查询 Runtime 任务状态

`POST /runtime/v1/tasks/status` · 权限：`透传 X-API-Key + 可选 X-Gateway-Token`

供 OpenViking 轮询指定 `session_id` 的执行状态、阶段、元数据、错误或结果。Runtime 须校验任务归属权限。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `session_id` | Body | string | 是 | `—` | `POST /runtime/v1/tasks` 返回的执行标识 |

**请求示例**

```bash
curl -X POST "$COMPILE_API_BASE_URL/runtime/v1/tasks/status" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"session_id": "session-123"}'
```

**返回示例**

```json
{
  "status": "running",
  "stage": "compile: agent",
  "error": null,
  "meta": {},
  "result": null
}
```

**返回字段**：`status`（`pending` / `running` / `cancelling` / `completed` / `failed` / `cancelled`）、`stage`（`string`）、`error`（`null`、字符串或 `{"code": "...", "message": "..."}`）、`meta`（`object`）与 `result`（`object | null`）。可选字段 [`meta.token_usage`](#查询单次-compile-运行) 表示累计 Token 用量。Runtime 可在 `meta.model_id` 中返回当前会话的模型 ID 或接入点 ID。
**SDK**：服务端到 Runtime 内部协议（仅 HTTP）。

### 取消 Runtime 任务

`POST /runtime/v1/tasks/cancel` · 权限：`透传 X-API-Key + 可选 X-Gateway-Token`

向 Runtime 发起协作式取消。清理未完成前可返回 `cancelling`，完成后返回 `cancelled`；对终态任务重复取消应幂等返回当前终态，且须校验任务归属权限。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `session_id` | Body | string | 是 | `—` | Runtime 执行标识 |

**请求示例**

```bash
curl -X POST "$COMPILE_API_BASE_URL/runtime/v1/tasks/cancel" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"session_id": "session-123"}'
```

**返回示例**

```json
{
  "status": "cancelling",
  "stage": "cancelling",
  "error": null,
  "meta": {},
  "result": null
}
```

**返回字段**：与 `POST /runtime/v1/tasks/status` 相同的状态对象结构。
**SDK**：服务端到 Runtime 内部协议（仅 HTTP）。

### 归档 Runtime 任务

`POST /runtime/v1/tasks/archive` · 权限：`透传 X-API-Key + 可选 X-Gateway-Token`

OpenViking 在本地提交或回滚前尝试归档已知会话。归档失败不改变任务终态。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `session_id` | Body | string | 是 | `—` | Runtime 执行标识 |
| `args` | Body | object | 否 | `null` | 原任务的 Runtime 参数 |

**请求示例**

```bash
curl -X POST "$COMPILE_API_BASE_URL/runtime/v1/tasks/archive" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"session_id": "session-123"}'
```

**返回示例**

```json
{}
```

**返回字段**：返回 `200 OK` 与 `{}`，不修改或删除原任务。
**SDK**：服务端到 Runtime 内部协议（仅 HTTP）。

## 编译 Agent 执行协议

`bot.compile.agent_runner` 为 `http` 时，编译 Runtime 把每一次模型调用交给 `bot.compile.agent_runner_url` 指向的 Agent 执行服务，而不是用内置的 agent 循环。执行服务实现下列三个端点：接收一次调用的任务，返回一次结果。Runtime 调用时转发任务的 `X-API-Key`、`X-OpenViking-Account`、`X-OpenViking-User`，以及可选的 `X-OpenViking-Actor-Peer` / `X-Tt-Logid`。产物的校验、引用标记的解析和发布仍由 Runtime 完成。Runtime 访问 OpenViking 服务时需要额外携带请求头（例如网关要求的凭证）的，用 `bot.ov_server.extra_headers` 配置，这些请求头会加在它发出的每个请求上。Agent Runtime 单次回复的长度有限时，用 `bot.compile.plan_batch_size` 调小页面规划每次请求处理的文档数，默认是 120。

### 创建 Agent 运行

`POST /agent/v1/runs` · 权限：`透传任务身份`

接收一次模型调用的任务，返回 `202 Accepted` 与 `run_id`。同一 `Idempotency-Key` 的重复请求必须返回同一个 `run_id`，不得重复执行。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `Idempotency-Key` | Header | string | 是 | `—` | 任务 ID、阶段、worker、尝试编号与序号，以冒号连接 |
| `task_id` | Body | string | 是 | `—` | 编译任务 ID |
| `stage` | Body | string | 是 | `—` | 阶段名，如 `map`、`page_plan` |
| `worker` | Body | string | 否 | `null` | worker 名称；决策类调用没有 |
| `attempt_id` | Body | string | 否 | `null` | worker 本次尝试的标识 |
| `messages` | Body | array | 是 | `—` | 到目前为止的对话，含此前的回复与修正要求。其中不出现任何工具名：agent 运行时自行说明如何读取输入、如何交付产物 |
| `files` | Body | object | 是 | `—` | 执行前已就位的只读文件：相对路径到内容 |
| `written` | Body | object | 是 | `{}` | 同一任务此前写出的文件，修正时提供 |
| `output` | Body | string | 否 | `null` | 允许写入的目录；为 `null` 时结果取自最终回复，agent 也可以把回复写进文件，Runtime 会依次检查回复和返回的文件 |
| `max_iterations` | Body | integer | 是 | `—` | 轮数上限 |
| `reads` | Body | array | 是 | `[]` | 可按需读取的 URI：Skill 与目标目录 |
| `cite` | Body | object | 否 | `null` | 产物可用 `[[sN]]` 标记引用的来源：编号到 `uri` 与 `label` |

**请求示例**

```bash
curl -X POST "$AGENT_RUNNER_URL/agent/v1/runs" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -H "Idempotency-Key: cmp_0123456789abcdef:map:map-5:a1:1" \
  -d '{
    "task_id": "cmp_0123456789abcdef",
    "stage": "map",
    "worker": "map-5",
    "attempt_id": "a1",
    "messages": [
      {"role": "system", "content": "Follow the Skill on the assigned materials..."},
      {"role": "user", "content": "Process assignment.json and write the requested Markdown files."}
    ],
    "files": {"assignment.json": "{\"pages\": [...]}", "inputs/shard.md": "## Source 1 of 3: ..."},
    "written": {},
    "output": "__compile_staging__/drafts/a1/output",
    "max_iterations": 70,
    "reads": ["viking://agent/skills/llm-wiki", "viking://resources/research-wiki"],
    "cite": {"1": {"uri": "viking://resources/research/a.md", "label": "A"}}
  }'
```

**返回示例**

```json
{
  "run_id": "run-123"
}
```

**返回字段**：异步执行返回 `202 Accepted` 与 `run_id`（`string`）；同步完成时也可直接返回 `200 OK` 与终态状态体（与 `POST /agent/v1/runs/status` 结构一致），无需轮询。无法接受的请求返回 `4xx`，且不开始执行。
**SDK**：Runtime 到 Agent 执行服务的内部协议（仅 HTTP）。

### 查询 Agent 运行状态

`POST /agent/v1/runs/status`

Runtime 轮询该端点，直到 `status` 不再是 `running`。完成时 `files` 是 agent 写在 `output` 下的文件（相对路径到内容），`usage` 的计数名与内置循环一致（`prompt_tokens`、`completion_tokens`、`total_tokens`、`cache_read_input_tokens`）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `run_id` | Body | string | 是 | `—` | 创建 Agent 运行时返回的标识 |

**请求示例**

```bash
curl -X POST "$AGENT_RUNNER_URL/agent/v1/runs/status" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"run_id": "run-123"}'
```

**返回示例**

```json
{
  "status": "completed",
  "text": "Wrote 3 pages.",
  "files": {"concept/cache.md": "# Cache\n\n..."},
  "usage": {"prompt_tokens": 1200, "completion_tokens": 300, "total_tokens": 1500, "cache_read_input_tokens": 0},
  "error": null
}
```

**返回字段**：`status` 为 `running`、`completed`、`failed` 或 `cancelled`。`failed` 时 `error` 为 `{"code": "...", "message": "..."}`；Runtime 把 `failed` 与 `cancelled` 都当作这次调用失败。
**SDK**：Runtime 到 Agent 执行服务的内部协议（仅 HTTP）。

### 取消 Agent 运行

`POST /agent/v1/runs/cancel`

编译任务被取消时由 Runtime 尽力调用，请求体与返回字段同「查询 Agent 运行状态」。

**请求示例**

```bash
curl -X POST "$AGENT_RUNNER_URL/agent/v1/runs/cancel" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"run_id": "run-123"}'
```

**SDK**：Runtime 到 Agent 执行服务的内部协议（仅 HTTP）。

## VikingBot 代理 API

OpenViking 服务端带 `--with-bot` 启动后在 `/bot/v1` 挂载（未启用返回 `503 Service Unavailable`，本地 VikingBot Gateway 不可达返回 `502 Bad Gateway`）。响应直接透传 VikingBot，不使用 `{status, result}` 标准响应格式；标准 Python/TypeScript/Go SDK 暂不封装本组端点。

### Bot 健康检查

`GET /bot/v1/health` · 权限：`无`

检查本地 VikingBot Gateway 是否已启用并可连通。

**请求参数**：无。

**请求示例**

```bash
curl http://localhost:1933/bot/v1/health
```

**返回示例**

```json
{
  "status": "healthy",
  "version": "0.1.0",
  "timestamp": "2026-07-24T09:00:00"
}
```

**返回字段**：`status`、`version` 与 `timestamp`。未启用 `--with-bot` 返回 `503`，后端不可达返回 `502`。
**SDK**：仅 HTTP。

### 发送对话消息

`POST /bot/v1/chat` · 权限：`已认证用户（需可转发 API Key）`

向 VikingBot 发送文本和/或图片并等待完整回复（超时 300 秒）。服务端会剥离客户端传入的 `openviking_connection` 并注入已认证连接。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `message` | Body | string | 条件必填 | `""` | 用户文本（`images` 为空时必填） |
| `images` | Body | array | 条件必填 | `[]` | 最多 4 个 OpenAI 风格 `{"type": "image_url", "image_url": {"url": "...", "detail"?: "auto"\|"low"\|"high"}}` 项（`message` 为空时必填）；支持 HTTPS URL 或内联 Base64 JPEG/PNG/GIF/WebP ≤ 10 MiB（拒绝 SVG 与本地路径） |
| `session_id` | Body | string | 否 | 自动生成 | 续接已有 Bot 会话的 ID |
| `context` | Body | array | 否 | `null` | 额外 `{role, content}` 上下文消息 |
| `need_reply` | Body | boolean | 否 | `true` | 是否需要 Bot 生成回复 |
| `disabled_tools` | Body | string[] | 否 | `[]` | 本次请求禁用的工具名列表 |
| `channel_id` | Body | string | 否 | `null` | 多 Channel 路由标识 |

**请求示例**

```bash
curl -X POST http://localhost:1933/bot/v1/chat \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"message": "总结当前项目进展", "session_id": "session-id"}'
```

**返回示例**

```json
{
  "session_id": "session-id",
  "response_id": "response-id",
  "message": "当前项目进展摘要如下。",
  "events": null,
  "relevant_memories": null,
  "token_usage": {
    "prompt_tokens": 120,
    "completion_tokens": 42,
    "total_tokens": 162
  },
  "timestamp": "2026-07-24T09:00:00"
}
```

**返回字段**：`session_id`、`response_id`、`message`、可选 `events` / `relevant_memories`、`token_usage` 与 `timestamp`。缺少可转发 API Key 返回 `401`，未启用 Bot 返回 `503`。
**SDK**：仅 HTTP。

### 流式对话（SSE）

`POST /bot/v1/chat/stream` · 权限：`已认证用户（需可转发 API Key）`

以 Server-Sent Events（`Content-Type: text/event-stream`）流式返回推理过程、工具调用与结果、增量正文及最终回复。请求体字段与 `POST /bot/v1/chat` 一致。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `message` | Body | string | 条件必填 | `""` | 用户文本（`images` 为空时必填） |
| `images` | Body | array | 条件必填 | `[]` | 最多 4 个 OpenAI 风格 `image_url` 项（`message` 为空时必填） |
| `session_id` | Body | string | 否 | 自动生成 | 续接已有 Bot 会话的 ID |
| `context` / `need_reply` / `disabled_tools` / `channel_id` | Body | mixed | 否 | 同 `/chat` | 可选对话控制字段 |

**请求示例**

```bash
curl -N -X POST http://localhost:1933/bot/v1/chat/stream \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"message": "分析当前知识库"}'
```

**返回示例**

```text
data: {"event":"reasoning_delta","data":"正在检查知识库...","timestamp":"2026-07-24T09:00:00"}

data: {"event":"tool_call","tool_call_id":"call_1","data":"find(\"architecture\")","timestamp":"2026-07-24T09:00:01"}

data: {"event":"tool_result","tool_call_id":"call_1","data":"3 matches","timestamp":"2026-07-24T09:00:01"}

data: {"event":"content_delta","data":"当前知识库包含","timestamp":"2026-07-24T09:00:02"}

data: {"event":"response","data":{"content":"当前知识库包含 3 个模块。","response_id":"response-id"},"timestamp":"2026-07-24T09:00:03"}
```

**返回字段**：返回 `200 OK`（`Content-Type: text/event-stream`，响应头含 `X-VikingBot-Session-ID`）。每帧 `data: <json>` 的 `event` 取值为 `reasoning`、`reasoning_delta`、`tool_call`、`tool_result`、`content_delta`、`iteration`、`response` 或 `error`。`tool_call` 与 `tool_result` 包含可选顶层字段 `tool_call_id`，用于在同一轮 `iteration` 内配对调用与结果（模型未返回 ID 而按工具下标回退时跨轮可能重复；`data` 仍为字符串；`/bot/v1/chat/channel/stream` 同样遵循此约定）。
**SDK**：仅 HTTP。

### 提交回复反馈

`POST /bot/v1/feedback` · 权限：`已认证用户（需可转发 API Key）`

针对已有助手回复 `response_id` 提交点赞、点踩或评分反馈。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `session_id` | Body | string | 是 | `—` | 包含目标回复的会话 ID |
| `response_id` | Body | string | 是 | `—` | 目标助手回复 ID |
| `feedback_type` | Body | string | 是 | `—` | `"thumb_up"`、`"thumb_down"` 或 `"rating"` |
| `feedback_score` | Body | number | 条件必填 | `null` | `feedback_type` 为 `"rating"` 时必填 |
| `feedback_reason` | Body | string | 否 | `null` | 结构化反馈原因标签 |
| `feedback_text` | Body | string | 否 | `null` | 自由文本反馈 |
| `channel_id` | Body | string | 否 | `null` | 多 Channel 路由标识 |

**请求示例**

```bash
curl -X POST http://localhost:1933/bot/v1/feedback \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"session_id": "session-id", "response_id": "response-id", "feedback_type": "thumb_up"}'
```

**返回示例**

```json
{
  "accepted": true,
  "response_id": "response-id",
  "session_id": "session-id",
  "feedback_type": "thumb_up",
  "feedback_delay_sec": 8.42,
  "timestamp": "2026-07-24T09:00:08"
}
```

**返回字段**：`accepted`、`response_id`、`session_id`、`feedback_type`、`feedback_delay_sec` 与 `timestamp`。目标回复不存在返回 `404`，评分类型未传 `feedback_score` 返回 `422`。
**SDK**：仅 HTTP。

### 中断 Bot 会话

`POST /bot/v1/sessions/{session_id}/interrupt` · 权限：`已认证用户`

中断活跃或排队中的 VikingBot 会话，转发调用方已认证的账号、用户、API Key 及可选 Actor Peer 请求头。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `session_id` | Path | string | 是 | `—` | 目标 Bot 会话 ID |

**请求示例**

```bash
curl -X POST http://localhost:1933/bot/v1/sessions/session-id/interrupt \
  -H "X-API-Key: your-key"
```

**返回示例**

```json
{
  "interrupted": true
}
```

**返回字段**：直接透传 VikingBot 响应（通常为 `{"interrupted": true}`）。
**SDK**：仅 HTTP。

### 向活跃会话追加输入

`POST /bot/v1/sessions/{session_id}/steer` · 权限：`已认证用户（需可转发 API Key）`

向正在流式输出的 VikingBot 会话追加用户输入。服务端会剥离客户端传入的 `openviking_connection` 并注入已认证连接。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `session_id` | Path | string | 是 | `—` | 活跃流式 Bot 会话 ID |
| `message` | Body | string | 是 | `—` | 追加到当前会话的用户输入 |
| `openviking_connection` | Body | object | 否 | 服务端剥离 | 客户端传入时会被忽略并由服务端注入已认证连接 |

**请求示例**

```bash
curl -X POST http://localhost:1933/bot/v1/sessions/session-id/steer \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"message": "继续下一步"}'
```

**返回示例**

```json
{
  "accepted": true
}
```

**返回字段**：直接透传 VikingBot 响应（通常为 `{"accepted": true}`）。
**SDK**：仅 HTTP。

## 相关文档

- [上下文编译指南](../../features/context-compilation.md)
- [VikingBot 使用指南](../../agents/vikingbot.md)
- [系统状态、任务与可观测 API](system-and-ops.md)
- [Skill API](skills.md)
- [HTTP API 与 SDK 约定](overview.md)
