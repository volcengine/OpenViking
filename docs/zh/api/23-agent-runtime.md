# Agent Runtime API

OpenViking 管理 Compile 配置、执行任务、快照和恢复。配置的 Agent Runtime 接收完整执行请求；内置 VikingBot 实现相同协议，用于本地部署。

## Compile 配置与执行

`compile_name` 由调用者提供，标识持久配置及其成功增量基线。名称由汉字、ASCII 字母、数字、下划线或连字符组成，纯 ASCII 名称最多 64 个字符，含汉字的名称总长最多 32 个字符，首字符不能是连字符，区分大小写，在同一 account 的同一用户内唯一；不同用户或不同 account 可以使用相同名称。普通空格和全角空格会转换为下划线；换行、制表符等其他空白字符直接拒绝。`task_id` 标识一次已受理的执行，使用 `cmp_` 前缀。同一个配置可以多次执行；多个配置可以指向同一个 `to`，各自维护独立基线和历史。

普通 Compile 在创建或更新配置、手动或定时提交新执行时，统一校验规范化后的目录 URI：

- 每个 `from` 都不能与 `to` 相同，也不能互为祖先或后代。
- `to` 的任何严格祖先或后代目录带有 `compile_target=true` 时拒绝请求；`to` 自身已有该 tag 时允许复用。
- `to` 不能是 `viking://user/{user_id}/memories/experiences` 或其任意层级子目录。`~/` 别名和末尾斜杠不能绕过限制；`experiences2` 等相似名称不被这条规则拒绝。

目标标签尚未可查询时，Compile 也可能拒绝互为祖先或后代的目标。相同目标可以复用，任务依次执行。不传 `from` 的独立 `skill="memory"` 就地整理模式不使用这些目录约束和目标标签。

### 创建配置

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

缺少 `compile_name` 或名称非法时直接报错，服务端不会生成备用名称。同一 account 的同一用户重名创建（包括并发创建）返回冲突，不覆盖配置或增量基线；不同用户可以创建同名配置。配置名称不支持修改。

`args.owner_user_id` 用于选择当前 account 内的归属用户，省略时使用当前认证用户。仅 GLOBAL 调用者可用，普通用户必须省略，否则返回 403。创建、更新、按名称执行和一次性执行都使用该参数；一次性执行时它决定任务归属用户。它不改变文件访问权限，也不改变执行时使用的 Runtime 凭据，且不进入保存的 Runtime 参数。委托的一次性任务仅对归属用户可见并可取消，提交方看不到该任务。`args.owner_id` 不再用于选择配置归属用户。

创建接口校验输入和权限，必要时创建 `to`，无需等待目标标签可查询。创建配置不会执行 Compile，也不会产生运行记录。

调度控制与 Runtime 参数分开保存。非空计划默认开启自动更新，除非显式指定 `auto_update=false`。计划必填 `frequency`（`daily`、`weekly` 或 `hourly`），时间和星期均按 UTC 计算。

按小时调度时，`interval_hours` 必填，取值为 1–23。若省略 `minute`，服务端会在 0–59 中随机分配一个固定分钟。首次运行从下一个匹配的分钟开始，后续按固定间隔调度。上一次定时任务尚未结束时，跳过本次执行。

按天或按周调度只传频率时，服务端在 UTC 00:00–03:59 中为计划分配固定时间。每周计划省略 `weekday` 时也会分配固定执行日（1 为周一，7 为周日）。只传 `hour`（0–23）时，在该小时内分配固定分钟，例如 `hour: 10` 对应 10:00–10:59。只传 `minute`（0–59）时，小时取 0。查询配置的 `update_schedule` 可查看分配结果。

定时执行要求开启 `compile_api.scheduler_enabled=true`，并通过
`expiry.cache.instance` 选择 Redis CacheRuntime。凭据加密保存，每次触发时重新验证
凭据及当前用户组权限。调度未启用或不可用时返回错误，不会退化为立即执行。禁用计划后
`next_triggered_slot` 为 null。

**升级提示**：从北京时间（UTC+8）升级到 UTC 时，服务端会自动换算已开启的每日和每周计划，保持实际触发时间不变。按小时间隔执行的计划不受影响。升级前已暂停的计划无法自动识别原时区。重新开启时，请将原计划换算为 UTC 并显式提交 `update_schedule`。每周计划换算后若跨天，还需调整 `weekday`。原样回传旧计划会使实际执行时间推迟 8 小时。

### 执行编译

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

执行 Compile 时传入 `compile_name`，会复用该配置中已保存的 `from`、`to`、`skill` 和 `instruction`。可通过 `args` 为本次执行设置 `session-id`、`loop_turn` 和 `is_full_mode`。`owner_user_id` 用于选择配置归属用户，但仅 GLOBAL 调用者可用。

`args.is_full_mode` 仅用于按名称运行。传入非布尔值（包括 `null`）或在创建配置、更新配置、一次性编译时传入该字段，均返回 `400 INVALID_ARGUMENT`。传入 `false` 与省略该字段等效。

**强制本次全量编译**

```json
{
  "compile_name": "research-summary",
  "args": {
    "is_full_mode": true
  }
}
```

直接提交 `from`、`to` 和 Skill URI 的写法已弃用。受理时，`Deprecation` 和 `Link` 响应头提供弃用日期和迁移指南。请先将这些输入连同 `compile_name` 提交到 `POST /api/v1/compile/create`，之后通过 `POST /api/v1/compile` 按名称执行。

传完整输入时始终执行一次性全量编译，即使同一输出目录已有配置，也不会修改配置或写入该配置的运行历史。`skill="memory"` 保留不传 `from` 的独立就地整理行为，不支持通过创建接口保存配置或开启定时执行。

两种普通执行形式都会校验目标，必要时创建目录。受理成功不代表目标标签已经可查询。补标独立进行，失败不会使 Compile 失败。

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

### CLI 与 SDK

如果 Agent 已安装完整版 `ov` CLI，可挂载整个 [ov-cli Skill 目录](https://github.com/volcengine/OpenViking/tree/main/examples/skills/ov-cli)，保留 `references/` 子目录，供 Agent 按需读取 Compile、Privacy 或 ACL 的操作说明。

```bash
ov compile create --compile-name research-summary --from viking://resources/research \
  --to viking://resources/research-wiki --skill viking://agent/skills/llm-wiki \
  --args '{"auto_update":true,"update_schedule":{"frequency":"daily","hour":10}}'
key=$(uuidgen)  # 只在新建一次提交时生成，重试时复用
ov compile --compile-name research-summary --idempotency-key "$key"

ov compile list --limit 20
ov compile get research-summary
ov compile update research-summary --auto-update false

ov compile runs list research-summary --limit 5
ov compile runs get research-summary "$task_id"
ov compile runs outputs research-summary "$task_id" --limit 20
```

按名称运行时，传入 `--args '{"is_full_mode":true}'` 可强制本次全量编译。不可同时传入 `--from`、`--to`、`--skill` 或 `--instruction`。

响应超时时，使用相同身份、参数和键重试，避免重复创建任务。`task_id` 取自提交结果或运行历史。列表和产物查询可用 `--cursor` 传入上一页的 `next_cursor`。`ov compile list` 默认只列出自己的配置，可用 `--compile-name <name>` 按名称筛选。管理员可用 `--scope account` 查看整个账号的配置。

`ov compile update` 先读取当前配置，合并本次修改后提交。未指定的字段保留，`--from` 替换全部来源。更新计划时传入完整的 `--update-schedule`，暂停用 `--auto-update false`。调度需要服务端启用调度器。修改配置不会立即触发编译。

`--args` 只替换给出的顶层键。用 `--unset-arg style` 删除已保存的顶层键 `style`，可重复传入来删除多个键。只能删除 `ov compile get` 中可见的键，同一次更新不能同时设置和删除同一个键。

服务端返回 `revision` 时，CLI 会在更新时自动带上该版本号，由服务端检查是否有并发修改。遇到冲突后先重新读取配置，核对变更再更新。旧服务端不返回版本，使用时请避免并发编辑。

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

### 配置与运行历史

| HTTP API | 结果 |
|----------|------|
| `GET /api/v1/compile/config?compile_name={compile_name}` | 公开配置输入、调度、创建与执行时间 |
| `POST /api/v1/compile/config/update` | 按请求体 `compile_name` 替换配置 |
| `GET /api/v1/compile/configs` | `configs` 和 `next_cursor`；按配置名称的字典序划分页，每页内部按 `last_run_time` 倒序排列（null 置后） |
| `GET /api/v1/compile/runs?compile_name={compile_name}` | `runs` 和 `next_cursor`，按 `created_at`、`task_id` 从新到旧排序 |
| `GET /api/v1/compile/runs/{task_id}?compile_name={compile_name}` | 本次执行冻结的 run |
| `GET /api/v1/compile/runs/{task_id}/outputs?compile_name={compile_name}` | 由本次快照推导的变更产出，包含 `outputs` 和 `next_cursor` |

配置列表默认使用 `scope=user`。账号管理员可以指定 `scope=account`，查看当前账号内各用户的配置。可传 `compile_name` 按名称筛选。

运行历史按当前账号、用户和 `compile_name` 查询。没有匹配的运行记录时返回空列表；指定运行记录不存在时，详情和产出接口返回 `404`。

列表接受 `limit`（1–100，默认 20）及可选 `cursor`。原样传递 `next_cursor`；null 表示结束。产出项包含 `uri`、`snapshot_id`、`latest_snapshot_id`、`change_type`。`snapshot_id` 是本次运行的产出快照；`latest_snapshot_id` 为查询时该文件的最新变更版本，无历史时为 null。最近变更可能是后续删除，此时读取该版本正文返回 `404`。

#### 运行记录与快照保留

Compile 保留最近 15 天内、或该 compile-name 最近 15 次完整成功的运行；最新增量基线和未结束的运行始终保留。清理每 5 分钟运行一次，只回收 Compile 创建、且不再被保留运行或当前基线引用的快照。一次性 Compile 任务清理采用更严格的规则：只回收该过期任务自己创建的快照；其中仍被其他配置使用的，会留在待回收记录里，不再被使用后由后续清理回收。其他 run 创建的快照（包括该任务复用的），会由创建它的 run 自身的清理流程自动回收。用户手动保存的快照不会被删除。

运行记录删除后，详情和产出接口会读取失败。没有文件变化时，Compile 不会新建快照，而是直接使用账号当前最新的快照；如果这个快照由另一个 compile-name 的过期 run 创建并被回收，读取该 run 的历史产出或版本会失败。Compile 执行不受影响。

配置更新必填 `compile_name`、`from`、`skill` 和顶层 `auto_update`。可选的 `instruction` 和 `args` 替换已保存的值。省略 `to` 或传 null 时沿用已保存的目标目录；传入不同的目录会把配置切换到该目录。旧目录保留已生成的产物和 `compile_target=true` 标签，新目录不能是旧目录的祖先或后代。

将配置查询返回的 `revision` 作为更新请求的顶层 `expected_revision` 传入。如果编译输入或调度设置已改变，服务端返回 HTTP 409 并保留当前配置。省略该字段时不检查版本。

只有配置所属用户或该配置保存的执行者可以更新配置。`from`、`to`、`skill` 与已保存值一致时不会重新校验目录权限，因此目标目录权限被回收后仍可关闭定时任务；这些字段发生变化时仍会按新值校验。

重新开启自动更新时，必须显式提交按 UTC 设置的顶层 `update_schedule`。其他更新中，省略该字段或传 null 时保留已有计划。关闭自动更新会保留计划并清除下次触发时间。更新时不要在 `args` 中传调度参数。

更新配置不会启动 Compile 或重置调用时间。修改 `instruction`、`args.model_name`、编辑或切换 Skill 都会保留上次成功的增量基线。增量运行中新加入的来源目录会完整处理。修改输出目录 `to` 会清空基线，下次执行全量编译。如需按新配置重新处理全部来源，按名称运行时传入 `args.is_full_mode=true`。

配置列表返回 `updated_by`，初始值为配置归属用户的 ID。更新时可在请求体顶层传入字符串 `updated_by`，最多 255 个 Unicode 字符；省略时记录当前认证用户的 ID。

嵌套 `args` 的私有字段在公开响应中脱敏并加密保存供执行使用：公开参数不变时保留私有值，修改含私有字段的嵌套子树时须重新传入这些私有字段，删除子树则同时删除其保存的私有值。

创建与执行时间使用 Unix 秒。

- `task_first_create_time` 记录 `POST /api/v1/compile/create` 保存配置的时间，保存后保持固定。
- `last_run_time` 记录最近一次成功受理的新 task 的 `created_at`。首次受理前为 null。后续失败或取消不回退，幂等重放不刷新。
- `last_task_id` 和 `last_task_status` 分别记录最近受理的任务 ID 和状态。首次运行前或历史配置缺少字段时为 null。状态可为 `queued`, `running`, `committing`, `completed`, `failed`, `cancelled`。

手动与定时提交均更新 `last_run_time`。`last_triggered_slot`、`next_triggered_slot` 分别以 UTC 返回上次和下次计划触发时间，手动执行不改变这两个时间。

run 冻结保存 `task_id`、`actor`、`status`、`created_at`、`started_at`、`finished_at`、`params`、`result`、`error`、`meta`。`params` 是本次受理时的完整公开输入及调度配置；`result` 包含 `created`、`updated`、`deleted` 数量，未执行时还包含 `completion_status: "noop"`。`meta` 仅包含：

| 字段 | 含义 |
|------|------|
| `trigger` | 配置的第一次受理运行为 `initial`，与触发来源和执行结果无关；后续运行为 `manual` 或 `scheduled` |
| `mode` | 实际执行策略：`full` 或 `incremental` |
| `base_snapshot` | 本次采用的成功源基线；完整重算时为 null |
| `start_snapshot` | 执行开始时冻结的来源及目标状态 |
| `finish_snapshot` | 发布或回滚完成后保留的目标快照；尚未提交时为 null |
| `skill_snapshot_id` | 恒为 null；Compile 不再为 Skill 创建快照，早前的 run 保留原值 |
| `noop_reason` | 仅 noop 运行存在：`empty_sources` 表示符合下述源目录跳过条件，`no_changes` 表示增量计划没有变化 |
| `model_id` | Runtime 最近一次上报的非空模型或接入点 ID，未上报时省略 |
| `token_usage` | 累计用量，包括 `input_tokens`、`output_tokens`、`cache_read_input_tokens` 和 `cache_creation_input_tokens`。失败或取消的任务也可包含用量，未采集时省略 |
| `error_code` | 执行失败时记录的错误码 |

无变化时可复用开始快照。没有成功基线，且所有 `from` 目录的文件索引计数为 0 且目录为空或仅包含以 `.` 开头的文件时，跳过编译。运行直接以 `completed` 结束，`result.completion_status` 为 `noop`，不会提交 Runtime。已有成功基线时仍会计算增量计划，以便处理删除。失败、取消不推进成功源基线。公开的配置、运行记录和任务响应不返回执行凭据。

成功运行会发布产物快照。完整交付且目标有文件新增、修改或删除时，会推进增量基线。部分交付后的增量运行即使没有修改目标，也可在处理完所有新增或修改的来源，并核对读取内容与冻结源快照一致后推进基线。回滚后，恢复的文件可能需要一段时间才可检索。

### 检查 Compile 可用性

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

配置不可用时，在结果中返回 `can_create: false`，不会因此返回 HTTP 错误。此接口仅检查配置和凭证，不探测执行后端的健康状态，也不校验具体 Compile 请求。

### Compile 路由向量

`POST /api/v1/compile/embeddings` 使用当前认证上下文生成临时路由文本的向量，不建立索引或保留文本。

请求体：必填 `target_uri`（已存在且有读取权限的资源或 Skill 命名空间目标）；可选 `texts`（字符串数组，默认 `[]`，最多 32 条，每条 1–1024 个字符且不能仅含空白）；可选 `expected_model`（模型指纹，非空值必须与当前模型一致）。

返回 `200 OK`，包含 `status: "ok"` 和 `result: {"model": "...", "vectors": [...]}`。向量按输入顺序排列；`texts` 为空时仅返回模型指纹和空向量数组。

### 按提交键查询任务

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

### 查询任务

普通用户只能查询自己创建的任务；任务不存在或属于其他用户时均返回 `404`。ROOT 查询使用独立的管理可见范围，且不能取消任务。

```http
GET /api/v1/tasks/{task_id}
```

```bash
ov task status cmp_01abc
```

任务进入终态后，响应还会包含结果或错误。


### 取消任务

```http
POST /api/v1/tasks/{task_id}/cancel
```

```bash
ov task cancel cmp_01abc
```

运行中的 Compile 任务进入 `cancelling`，直到执行停止并完成必要清理。恢复使用冻结的目标开始快照，只影响 `to`，不恢复来源目录。发布或回滚完成后才能收敛终态；失败或取消不推进成功增量基线。重复取消已经取消的任务是幂等的。

| Status | 常见 Stage |
|--------|------------|
| `pending` | `queued` |
| `running` | 执行端返回的执行 Stage，例如 `agent`、`writing` |
| `cancelling` | 收敛当前进程内工作和清理资源 |
| `completed` | `completed`、`salvaged` |
| `failed` | 失败发生时的 Stage；响应包含 `error` |
| `cancelled` | `cancelled` |

### 旧接口

OV 上的以下旧 VikingBot 代理路由已经停用，只返回迁移提示：

```http
POST /bot/v1/compile
GET /bot/v1/compile/{task_id}
POST /bot/v1/compile/{task_id}/cancel
```

创建任务使用 `/api/v1/compile`，查询和取消统一使用 `/api/v1/tasks/{task_id}`。

## Runtime 执行接口

以下接口由 `compile_api.base_url` 指向的执行服务提供，供 OV 调用。应用通过前述 Compile API 提交任务。

### 创建执行任务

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

OV 通过 `X-API-Key` 传递当前用户的 OV API Key；配置 `compile_api.gateway_token` 时还会发送 `X-Gateway-Token`。这些凭证不能出现在公开任务结果中。

接受请求后返回 `202 Accepted`，响应包含执行端标识：

```json
{"session_id": "session-123"}
```

同一用户的相同 `Idempotency-Key` 必须返回同一个 `session_id`，不能重复执行。`session_id` 用于执行端查询和取消；应用查询 OV 任务时使用 `task_id`。

创建成功返回 HTTP `202` 和非空 `session_id`。查询、取消和归档成功返回 HTTP `200`。查询返回 `200` 仅说明请求成功，任务结果由响应体的 `status` 决定。

创建或查询超时、HTTP 状态码不符合约定、响应无效或查询得到 `failed` 时，内核停止请求执行进度，按开始快照回滚目标目录，不推进增量进度。Compile 任务失败后，Task 和运行记录在 `result.code` 中保存错误码。用户停止任务时，内核只对已知会话尝试一次取消，即使 Runtime 仍返回 `cancelling` 也继续本地回滚。

### 查询与取消执行任务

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

### 归档执行任务

```http
POST /runtime/v1/tasks/archive
```

请求体包含必填的 `session_id` 和可选的原始任务 `args`，沿用状态查询的鉴权和任务归属校验。该接口为空操作占位：返回 `200 OK` 和 `{}`，不修改或删除任务，允许重复调用。

OpenViking 在提交或回滚本地更改前尝试归档已知会话。归档失败不影响任务结果。

## 相关文档

- [后台任务](17-tasks.md) - 通用任务查询、取消和列表接口
- [上下文编译](../context-compilation/01-overview.md) - Compile 使用场景和示例
- [Skills API](04-skills.md) - 管理 Compile 使用的 Skill
