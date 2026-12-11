---
description: Agent Runtime 交互与 VikingBot 问答/会话代理相关的 HTTP API 参考。
---

# Agent Runtime 与 VikingBot API

Agent Runtime 交互与 VikingBot 问答/会话代理相关的 HTTP API 参考。

---

## Agent Runtime API

OpenViking 管理 Compile 配置、执行任务、快照和恢复。配置的 Agent Runtime 接收完整执行请求；内置 VikingBot 实现相同协议，用于本地部署。

### Compile 配置与执行

`compile_name` 由调用者提供，标识持久配置及其成功增量基线。名称由汉字、ASCII 字母、数字、下划线或连字符组成，纯 ASCII 名称最多 64 个字符，含汉字的名称总长最多 32 个字符，首字符不能是连字符，区分大小写，在同一账号的同一用户内唯一；不同用户或不同账号可以使用相同名称。普通空格和全角空格会转换为下划线；换行、制表符等其他空白字符直接拒绝。`task_id` 标识一次已受理的执行，使用 `cmp_` 前缀。同一个配置可以多次执行；多个配置可以指向同一个 `to`，各自维护独立基线和历史。

普通 Compile 在创建或更新配置、手动或定时提交新执行时，统一校验规范化后的目录 URI：

- 每个 `from` 都不能与 `to` 相同，也不能互为祖先或后代。
- `to` 的任何严格祖先或后代目录带有 `compile_target=true` 时拒绝请求；`to` 自身已有该 tag 时允许复用。
- `to` 不能是 `viking://user/{user_id}/memories/experiences` 或其任意层级子目录。`~/` 别名和末尾斜杠不能绕过限制；`experiences2` 等相似名称不被这条规则拒绝。

目标标签尚未可查询时，Compile 也可能拒绝互为祖先或后代的目标。相同目标可以复用，任务依次执行。不传 `from` 的独立 `skill="memory"` 就地整理模式不使用这些目录约束和目标标签。

#### 创建配置

```http
POST /api/v1/compile/create
```

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `compile_name` | string | 是 | 调用者指定的配置名称；空格会转换为下划线，返回规范化后的名称 |
| `from` | string[] | 是 | 1 至 100 个来源目录，按 URI 解析后去重计数 |
| `to` | string | 是 | 调用者可写、与来源不重叠的输出目录 |
| `skill` | string | 是 | 可读的 Skill 目录或其 `SKILL.md` URI |
| `instruction` | string | 否 | 补充指令；null 使用 Skill 默认行为 |
| `args` | object | 否 | Runtime 参数；`owner_user_id` 仅 GLOBAL 调用者可用，`auto_update` / `update_schedule` 为调度控制 |

```bash
curl -X POST http://localhost:1933/api/v1/compile/create \
  -H 'Content-Type: application/json' -H 'X-API-Key: your-key' \
  -d '{
    "compile_name": "research-summary",
    "from": ["viking://resources/research"],
    "to": "viking://resources/research-wiki",
    "skill": "viking://agent/skills/llm-wiki",
    "instruction": "整理成保留证据引用的中文知识库。",
    "args": {
      "auto_update": true,
      "update_schedule": {"frequency": "daily", "hour": 10, "minute": 0}
    }
  }'
```

返回 `200 OK`：

```json
{"status":"ok","result":{"compile_name":"research-summary"}}
```

缺少 `compile_name` 或名称非法时直接报错，服务端不会生成备用名称。同一账号的同一用户重名创建（包括并发创建）返回冲突，不覆盖配置或增量基线；不同用户可以创建同名配置。配置名称不支持修改。

`args.owner_user_id` 用于选择当前账号内的归属用户，省略时使用当前认证用户。仅 GLOBAL 调用者可用，普通用户必须省略，否则返回 403。创建、更新、按名称执行和一次性执行都使用该参数；一次性执行时它决定任务归属用户。它不改变文件访问权限，也不改变执行时使用的 Runtime 凭据，且不进入保存的 Runtime 参数。委托的一次性任务仅对归属用户可见并可取消，提交方看不到该任务。`args.owner_id` 不再用于选择配置归属用户。

创建接口校验输入和权限，必要时创建 `to`，无需等待目标标签可查询。创建配置不会执行 Compile，也不会产生运行记录。

调度控制与 Runtime 参数分开保存。非空计划默认开启自动更新，除非显式指定 `auto_update=false`。计划必填 `frequency`（`daily` 或 `weekly`），使用北京时间（`Asia/Shanghai`）。

只传频率时，服务端在 00:00–03:59 中为计划分配固定时间。每周计划省略 `weekday` 时也会分配固定执行日（1 为周一，7 为周日）。只传 `hour`（0–23）时，在该小时内分配固定分钟，例如 `hour: 10` 对应 10:00–10:59。只传 `minute`（0–59）时，小时取 0。查询配置的 `update_schedule` 可查看分配结果。

定时执行要求开启 `compile_api.scheduler_enabled=true`，并通过
`expiry.cache.instance` 选择 Redis CacheRuntime。凭据加密保存，每次触发时重新验证
凭据及当前用户组权限。调度未启用或不可用时返回错误，不会退化为立即执行。禁用计划后
`next_triggered_slot` 为 null。

#### 执行编译

```http
POST /api/v1/compile
```

只接受以下两种互斥请求：

```json
{"compile_name":"research-summary"}
```

```json
{
  "from":["viking://resources/research"],
  "to":"viking://resources/research-wiki",
  "skill":"viking://agent/skills/llm-wiki",
  "instruction":"整理成保留证据引用的中文知识库。",
  "args":{}
}
```

执行 Compile 时传入 `compile_name`，会复用该配置中已保存的 `from`、`to`、`skill` 和 `instruction`。可通过 `args` 为本次执行设置 `session-id` 和 `loop_turn`。`owner_user_id` 用于选择配置归属用户，但仅 GLOBAL 调用者可用。

直接提交 `from`、`to` 和 Skill URI 的写法已弃用。受理时，`Deprecation` 和 `Link` 响应头提供弃用日期和迁移指南。请先将这些输入连同 `compile_name` 提交到 `POST /api/v1/compile/create`，之后通过 `POST /api/v1/compile` 按名称执行。

传完整输入时始终执行一次性全量编译，即使同一输出目录已有配置，也不会修改配置或写入该配置的运行历史。`skill="memory"` 保留不传 `from` 的独立就地整理行为，不支持通过创建接口保存配置或开启定时执行。

两种普通执行形式都会校验目标，必要时创建目录。受理成功不代表目标标签已经可查询。补写标签独立异步执行，失败不会使 Compile 失败。

执行接口拒绝调度控制。`args.mode`、`last_compile_time`、`changes` 和 `operation_id` 不是公开执行参数；执行计划由 OpenViking 生成。

VikingBot Simple 模式接受正整数 `args.loop_turn`，将本次任务的最大轮数设为 `max(150, loop_turn)`，任务可以提前完成。例如 `--args '{"loop_turn":300}'` 允许最多 300 轮。省略或传入其他类型、非正数时沿用服务默认上限（通常为 150 轮）。Complex 模式忽略此参数。

VikingBot 的 Simple 和 Complex 模式均以首次任务 ID 创建本地会话。后续运行传入 `--args '{"session-id":"cmp_…"}'` 即可继续该会话。每次运行都有独立的任务 ID，供查询和取消使用。并发 worker 的轮次按分工标识写入同一份会话 JSONL。

每次成功受理均返回 `202 Accepted` 和通用 TaskRecord：

```json
{
  "status":"ok",
  "result":{
    "task_id":"cmp_0123456789abcdef",
    "task_type":"compile",
    "status":"pending",
    "stage":"queued",
    "resource_id":"viking://resources/research-wiki"
  }
}
```

执行重试可使用 `Idempotency-Key`；查询和取消使用 `/api/v1/tasks/{task_id}`。手动执行使用当前调用者的权限和连接，不借用保存的调度凭据。GLOBAL 调用者可在一次性执行中通过 `args.owner_user_id` 指定其他用户作为任务归属；该任务仅对归属用户可见并可取消，文件访问和 Runtime 调用仍使用调用方凭据。

源目录被删除或移动后，新执行在创建任务前返回 HTTP `404` / `NOT_FOUND`。错误标明缺失的 Viking URI，`details.type="compile source directory"`，并提示修改配置中的源目录后重试；权限错误保持独立。使用相同 `Idempotency-Key` 恢复已有提交时，不重新校验源目录。

#### CLI 与 SDK

```bash
ov compile create --compile-name research-summary --from viking://resources/research \
  --to viking://resources/research-wiki --skill viking://agent/skills/llm-wiki \
  --args '{"auto_update":true,"update_schedule":{"frequency":"daily","hour":10}}'
ov compile --compile-name research-summary
```

`--args` 是 JSON 对象。创建必须传入 `--compile-name` 并返回该配置名称；两种执行方式都返回任务 ID。

::: code-group

```python [Python]
created = client.create_compile_task(
    ["viking://resources/research"],
    "viking://resources/research-wiki",
    "viking://agent/skills/llm-wiki",
    compile_name="research-summary",
)
task = client.compile(compile_name=created["compile_name"])
```

```ts [TypeScript]
const created = await client.createCompileTask({
  compile_name: "research-summary",
  from: ["viking://resources/research"],
  to: "viking://resources/research-wiki",
  skill: "viking://agent/skills/llm-wiki",
});
const task = await client.compile({ compile_name: created.compile_name });
```

```go [Go]
created, err := client.CreateCompileTask(ctx, "research-summary", openviking.CompileInput{
    FromURIs: []string{"viking://resources/research"},
    To: "viking://resources/research-wiki",
    Skill: "viking://agent/skills/llm-wiki",
})
if err != nil { return err }
task, err := client.Compile(ctx, openviking.CompileRequest{CompileName: created["compile_name"].(string)})
```

:::

Python 示例使用 `SyncHTTPClient`；使用 `AsyncHTTPClient` 时添加 `await`。

#### 配置与运行历史

| HTTP API | 结果 |
|----------|------|
| `GET /api/v1/compile/config?compile_name={compile_name}` | 公开配置输入、调度、创建与执行时间 |
| `POST /api/v1/compile/config/update` | 按请求体 `compile_name` 替换配置 |
| `GET /api/v1/compile/configs` | `configs` 和 `next_cursor`；按配置名称的字典序划分页，每页内部按 `last_run_time` 倒序排列（null 置后） |
| `GET /api/v1/compile/runs?compile_name={compile_name}` | `runs` 和 `next_cursor`，按 `created_at`、`task_id` 从新到旧排序 |
| `GET /api/v1/compile/runs/{task_id}?compile_name={compile_name}` | 本次执行冻结的运行记录 |
| `GET /api/v1/compile/runs/{task_id}/outputs?compile_name={compile_name}` | 由本次快照推导的变更产出，包含 `outputs` 和 `next_cursor` |

配置列表默认使用 `scope=user`。账号管理员可以指定 `scope=account`，查看当前账号内各用户的配置。可传 `compile_name` 按名称筛选。

运行历史按当前账号、用户和 `compile_name` 查询。没有匹配的运行记录时返回空列表；指定运行记录不存在时，详情和产出接口返回 `404`。

列表接受 `limit`（1–100，默认 20）及可选 `cursor`。原样传递 `next_cursor`；null 表示结束。产出项包含 `uri`、`snapshot_id`、`latest_snapshot_id`、`change_type`。`snapshot_id` 是本次运行的产出快照；`latest_snapshot_id` 为查询时该文件的最新变更版本，无历史时为 null。最近变更可能是后续删除，此时读取该版本正文返回 `404`。

配置更新必填 `compile_name`、`from`、`skill` 和顶层 `auto_update`。可选的 `instruction` 和 `args` 替换已保存的值。省略 `to` 或传 null 时沿用已保存的目标目录；传入不同的目录会把配置切换到该目录。旧目录保留已生成的产物和 `compile_target=true` 标签，新目录不能是旧目录的祖先或后代。

只有配置所属用户或该配置保存的执行者可以更新配置。`from`、`to`、`skill` 与已保存值一致时不会重新校验目录权限，因此目标目录权限被回收后仍可关闭定时任务；这些字段发生变化时仍会按新值校验。

省略顶层 `update_schedule` 或传 null 时保留已有计划。开启自动更新需要本次提供或已保存的计划；关闭自动更新会保留计划并清除下次触发时间。更新时不要在 `args` 中传调度参数。

更新配置不会启动 Compile 或重置调用时间。除 `to` 外的输入变化会保留上次成功的增量基线；修改 `to` 会清空基线，下一次运行需要全量编译。指令、Skill、Skill 版本或 `model_name` 变化时，下一次运行需要全量编译。增量运行中新加入的来源目录会完整处理。

配置列表返回 `updated_by`，初始值为配置归属用户的 ID。更新时可在请求体顶层传入字符串 `updated_by`，最多 255 个 Unicode 字符；省略时记录当前认证用户的 ID。

嵌套 `args` 的私有字段在公开响应中脱敏并加密保存供执行使用：公开参数不变时保留私有值，修改含私有字段的嵌套子树时须重新传入这些私有字段，删除子树则同时删除其保存的私有值。

创建与执行时间使用 Unix 秒。

- `task_first_create_time` 记录 `POST /api/v1/compile/create` 保存配置的时间，保存后保持固定。
- `last_run_time` 记录最近一次成功受理的新 task 的 `created_at`。首次受理前为 null。后续失败或取消不回退，幂等重放不刷新。

手动与定时提交均更新 `last_run_time`。`last_triggered_slot`、`next_triggered_slot` 仅用于调度，手动执行不推进 slot。

冻结的运行记录保存 `task_id`、`actor`、`status`、`created_at`、`started_at`、`finished_at`、`params`、`result`、`error`、`meta`。`params` 是本次受理时的完整公开输入及调度配置；`result` 包含 `created`、`updated`、`deleted` 数量，未执行时还包含 `completion_status: "noop"`。`meta` 仅包含：

| 字段 | 含义 |
|------|------|
| `trigger` | 配置的第一次受理运行为 `initial`，与触发来源和执行结果无关；后续运行为 `manual` 或 `scheduled` |
| `mode` | 实际执行策略：`full` 或 `incremental` |
| `base_snapshot` | 本次采用的成功源基线；完整重算时为 null |
| `start_snapshot` | 执行开始时冻结的来源及目标状态 |
| `finish_snapshot` | 发布或回滚完成后保留的目标快照；尚未提交时为 null |
| `skill_snapshot_id` | Skill 快照；系统 Skill 为 null |
| `noop_reason` | 仅 noop 运行存在：`empty_sources` 表示符合下述源目录跳过条件，`no_changes` 表示增量计划没有变化 |

无变化时可复用开始快照。没有成功基线，且所有 `from` 目录的文件索引计数为 0 且目录为空或仅包含以 `.` 开头的文件时，跳过编译。运行直接以 `completed` 结束，`result.completion_status` 为 `noop`，不会提交 Runtime。已有成功基线时仍会计算增量计划，以便处理删除。失败、取消不推进成功源基线。公开的配置、运行记录和任务响应不返回执行凭据。

成功运行会发布产物快照。完整交付且目标有文件新增、修改或删除时，会推进增量基线。部分交付后的增量运行即使没有修改目标，也可在处理完所有新增或修改的来源，并核对读取内容与冻结源快照一致后推进基线。回滚后，恢复的文件可能需要一段时间才可检索。

#### 检查 Compile 可用性

```http
GET /api/v1/compile/capabilities
```

使用当前认证上下文，无需请求参数。返回 `200 OK`：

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

| 字段 | 含义 |
|------|------|
| `configured` | 是否已配置 Compile 执行端点 |
| `can_create` | 当前认证上下文是否允许向该端点提交任务 |
| `reason_code` | 未配置端点时为 `NOT_CONFIGURED`；远程端点需要可转发的 OV API Key 时为 `API_KEY_REQUIRED`；其他情况为 `null` |

配置不可用时，在结果中返回 `can_create: false`，不会因此返回 HTTP 错误。此接口仅检查配置和凭据，不探测执行后端的健康状态，也不校验具体 Compile 请求。

#### Compile 路由向量

`POST /api/v1/compile/embeddings` 使用当前认证上下文生成临时路由文本的向量，不建立索引或保留文本。

请求体：必填 `target_uri`（已存在且有读取权限的资源或 Skill 命名空间目标）；可选 `texts`（字符串数组，默认 `[]`，最多 32 条，每条 1–1024 个字符且不能仅含空白）；可选 `expected_model`（模型指纹，非空值必须与当前模型一致）。

返回 `200 OK`，包含 `status: "ok"` 和 `result: {"model": "...", "vectors": [...]}`。向量按输入顺序排列；`texts` 为空时仅返回模型指纹和空向量数组。

#### 按提交键查询任务

```http
GET /api/v1/compile/submissions/{key}
```

创建任务的响应丢失或超时时，可通过此接口找回任务。传入的键必须与 `POST /api/v1/compile` 请求中可选的 `Idempotency-Key` 请求头一致。

| 参数 | 位置 | 类型 | 必填 | 说明 |
|------|------|------|------|------|
| `key` | 路径 | string | 是 | 长度为 16–128 个字符；仅允许字母、数字、`:`、`.`、`_` 和 `-` |

```bash
curl http://localhost:1933/api/v1/compile/submissions/studio-compile-001 \
  -H "X-API-Key: your-key"
```

返回 `200 OK`，其中 `status` 为 `"ok"`，`result` 为已有的 OV 任务记录，结构与上方创建任务响应一致。查询范围限定为当前账号和用户，不会创建任务。提交不存在（包括键仅被其他用户使用）时返回 `404`；键格式不合法时返回 `400 INVALID_ARGUMENT`。

用任务归属用户的凭据查询提交键。重试创建请求时，复用相同的调用身份、`Idempotency-Key` 和请求参数。同一任务归属下，使用同一键提交不同参数会返回 `409`。未传入该请求头的创建请求，不提供用于此查询的提交键。

#### 查询任务

普通用户只能查询自己创建的任务；任务不存在或属于其他用户时均返回 `404`。ROOT 查询使用独立的管理可见范围，且不能取消任务。

```http
GET /api/v1/tasks/{task_id}
```

```bash
ov task status cmp_01abc
```

任务进入终态后，响应还会包含结果或错误。

#### 取消任务

```http
POST /api/v1/tasks/{task_id}/cancel
```

```bash
ov task cancel cmp_01abc
```

运行中的 Compile 任务进入 `cancelling`，直到执行停止并完成必要清理。恢复使用冻结的目标开始快照，只影响 `to`，不恢复来源目录。发布或回滚完成后才能收敛终态；失败或取消不推进成功增量基线。重复取消已经取消的任务是幂等的。

| 状态（Status） | 常见阶段（Stage） |
|--------|------------|
| `pending` | `queued` |
| `running` | 执行端返回的执行 Stage，例如 `agent`、`writing` |
| `cancelling` | 收敛当前进程内工作和清理资源 |
| `completed` | `completed`、`salvaged` |
| `failed` | 失败发生时的 Stage；响应包含 `error` |
| `cancelled` | `cancelled` |

#### 旧接口

OV 上的以下旧 VikingBot 代理路由已经停用，只返回迁移提示：

```http
POST /bot/v1/compile
GET /bot/v1/compile/{task_id}
POST /bot/v1/compile/{task_id}/cancel
```

创建任务使用 `/api/v1/compile`，查询和取消统一使用 `/api/v1/tasks/{task_id}`。

### Runtime 执行接口

以下接口由 `compile_api.base_url` 指向的执行服务提供，供 OV 调用。应用通过前述 Compile API 提交任务。

#### 创建执行任务

```http
POST /runtime/v1/tasks
Idempotency-Key: <OV task_id>
```

```json
{
  "task_type": "compile",
  "payload": {
    "from": ["viking://resources/research"],
    "to": "viking://resources/research-wiki",
    "skill": "viking://agent/skills/wiki",
    "instruction": "整理成知识库"
  }
}
```

`task_type` 和 `payload` 均必填。当前只支持 `task_type="compile"`；`payload` 始终包含解析后的 `from`、`to`、`skill`，可选的 `instruction`、Runtime `args`，以及服务端生成的执行计划。Runtime 不解析 `compile_name`，也不接收调度控制；一次性全量计划不要求来源快照。不支持的类型或无效的 payload 返回 `4xx`，不创建执行任务。

OV 通过 `X-API-Key` 传递当前用户的 OV API Key；配置 `compile_api.gateway_token` 时还会发送 `X-Gateway-Token`。这些凭据不能出现在公开任务结果中。

接受请求后返回 `202 Accepted`，响应包含执行端标识：

```json
{"session_id": "session-123"}
```

同一用户的相同 `Idempotency-Key` 必须返回同一个 `session_id`，不能重复执行。`session_id` 用于执行端查询和取消；应用查询 OV 任务时使用 `task_id`。

#### 查询与取消执行任务

```http
POST /runtime/v1/tasks/status
POST /runtime/v1/tasks/cancel
```

两个接口均使用以下请求体：

```json
{"session_id": "session-123"}
```

两个接口均返回执行状态，例如：

```json
{
  "status": "running",
  "stage": "compile: agent",
  "error": null,
  "meta": {},
  "result": null
}
```

`status` 可为 `pending`、`running`、`cancelling`、`completed`、`failed` 或 `cancelled`。取消请求可以先返回 `cancelling`，实际执行停止并完成清理后再返回 `cancelled`；重复取消已结束任务返回其当前终态。查询和取消均须校验任务归属。

#### 归档执行任务

```http
POST /runtime/v1/tasks/archive
```

请求体包含必填的 `session_id` 和可选的原始任务 `args`，沿用状态查询的鉴权和任务归属校验。该接口为空操作占位：返回 `200 OK` 和 `{}`，不修改或删除任务，允许重复调用。

Compile 的 Runtime session 进入 `completed`、`failed` 或 `cancelled` 时，OV 调用该接口；没有 Runtime session 的任务不触发归档。归档采用尽力通知方式，请求失败不影响任务终态。

---

## VikingBot API

OpenViking Server 启用 `--with-bot` 后，会在 `/bot/v1` 下代理 VikingBot 的核心交互接口。未启用 Bot 时，这些端点返回 `503`。

### health()

检查 Bot Gateway 是否可用。

**HTTP API**

```bash
curl http://localhost:1933/bot/v1/health
```

**响应示例**

```json
{
  "status": "healthy",
  "version": "0.1.0",
  "timestamp": "2026-07-24T09:00:00"
}
```

### chat()

发送文本和/或图片并等待完整回复。`session_id` 可省略；省略时 Gateway 会创建新会话。

| 字段 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| `message` | string | 条件必填 | `""` | 用户文本；`images` 为空时必填 |
| `images` | array | 条件必填 | `[]` | 最多 4 个 OpenAI 风格的 `image_url`；`message` 为空时必填 |
| `session_id` | string | 否 | 自动生成 | 继续已有会话时传入 |
| `context` | array | 否 | `null` | 额外上下文消息，每项包含 `role` 和 `content` |
| `need_reply` | boolean | 否 | `true` | 是否需要 Bot 回复 |
| `disabled_tools` | string[] | 否 | `[]` | 本次请求禁用的工具名 |
| `channel_id` | string | 否 | `null` | 多 Channel 路由标识 |

**HTTP API**

```bash
curl -X POST http://localhost:1933/bot/v1/chat \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"message":"总结我的项目进展","session_id":"optional-session-id"}'
```

图片可以使用模型可访问的 HTTPS URL，或内联 Base64 Data URL：

```bash
curl -X POST http://localhost:1933/bot/v1/chat \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "message": "描述这张图片",
    "images": [{
      "type": "image_url",
      "image_url": {
        "url": "https://example.com/photo.png"
      }
    }]
  }'
```

内联 Base64 图片支持 JPEG、PNG、GIF 和 WebP，解码后单张最大 10 MiB；内联 SVG 和 MIME
签名不匹配的图片会被拒绝。对于 HTTPS URL，Gateway 只校验 URL 结构，不会下载或检查远程
资源，因此远程格式支持及相关错误由具体 provider 决定。本地文件路径仍会被拒绝。可选的
`detail` 支持 `auto`、`low`、`high`；为获得最好的模型兼容性，建议省略。

**响应示例**

```json
{
  "session_id": "session-id",
  "response_id": "response-id",
  "message": "这是当前项目进展摘要……",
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

### chat_stream()

以 Server-Sent Events 返回推理、工具调用、增量内容和最终响应事件。请求字段与 `chat()` 相同；Gateway 会自动启用流式模式。

**HTTP API**

```bash
curl -N -X POST http://localhost:1933/bot/v1/chat/stream \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"message":"分析当前知识库"}'
```

**SSE 响应示例**

每条消息使用 `data: <json>` 格式，响应头 `X-VikingBot-Session-ID` 包含本次会话 ID。

```text
data: {"event":"reasoning_delta","data":"正在检查知识库…","timestamp":"2026-07-24T09:00:00"}

data: {"event":"content_delta","data":"当前知识库包含","timestamp":"2026-07-24T09:00:01"}

data: {"event":"response","data":{"content":"当前知识库包含……","response_id":"response-id"},"timestamp":"2026-07-24T09:00:02"}
```

`event` 可能为 `reasoning`、`reasoning_delta`、`tool_call`、`tool_result`、`content_delta`、`iteration` 或 `response`。

`tool_call_id` 是 `tool_call` 和 `tool_result` 事件的可选顶层字段。该字段存在时，调用与结果使用同一个 VikingBot 已有的工具调用 ID。客户端可在同一轮 `iteration` 内按 ID 配对。ID 在不同轮次间可能重复，例如模型接口未返回 ID 时，VikingBot 会按该轮响应中的工具下标补值。`data` 仍为字符串。`/bot/v1/chat/channel/stream` 也遵循此约定。

### feedback()

对已经生成的回复提交显式反馈。

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `session_id` | string | 是 | 产生目标回复的会话 ID |
| `response_id` | string | 是 | 目标助手回复 ID |
| `feedback_type` | string | 是 | `thumb_up`、`thumb_down` 或 `rating` |
| `feedback_score` | number | 条件必填 | `feedback_type=rating` 时必须提供 |
| `feedback_reason` | string | 否 | 反馈原因标签 |
| `feedback_text` | string | 否 | 自由文本反馈 |
| `channel_id` | string | 否 | 多 Channel 路由标识 |

**HTTP API**

```bash
curl -X POST http://localhost:1933/bot/v1/feedback \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "session_id":"session-id",
    "response_id":"response-id",
    "feedback_type":"thumb_up"
  }'
```

**响应示例**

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

目标回复不存在时返回 `404`；`rating` 缺少 `feedback_score` 时返回请求校验错误。

### interrupt_session()

中断活跃或排队中的 Bot 会话。OpenViking 会把已认证的账号和用户身份转发给本地 VikingBot Gateway。

```http
POST /bot/v1/sessions/{session_id}/interrupt
```

**HTTP API**

```bash
curl -X POST http://localhost:1933/bot/v1/sessions/session-id/interrupt \
  -H "X-API-Key: your-key"
```

**响应示例**

响应体由 VikingBot 透传；典型响应如下：

```json
{
  "interrupted": true
}
```

### steer_session()

向活跃的流式 Bot 会话追加用户输入。OpenViking 会丢弃客户端提交的
`openviking_connection`，并在转发前附加已认证的 OpenViking 连接信息。

```http
POST /bot/v1/sessions/{session_id}/steer
Content-Type: application/json
```

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `message` | string | 是 | 追加到活跃会话的用户输入 |
| `openviking_connection` | object | 否 | 客户端传入时会被忽略；OpenViking 会附加已认证连接 |

**HTTP API**

```bash
curl -X POST http://localhost:1933/bot/v1/sessions/session-id/steer \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"message":"继续下一步"}'
```

**响应示例**

响应体由 VikingBot 透传；典型响应如下：

```json
{
  "accepted": true
}
```

### 客户端范围

标准 OpenViking Python、TypeScript 和 Go SDK 当前不封装 Bot 代理接口；Chat 可通过 `ov` CLI 与 HTTP 使用。VikingBot Gateway 自身还提供 Session 和 Channel API，详见 [VikingBot 文档](https://github.com/volcengine/OpenViking/blob/main/bot/README_CN.md#http-api)。

---

## 相关文档

- [HTTP API 与 SDK 约定](overview.md)
- [CLI 命令参考](../cli/ov.md)
