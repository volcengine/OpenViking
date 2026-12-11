---
description: Account/User/Peer 多租户管理、资源 ACL 访问控制与隐私配置的 HTTP API 参考。
---

# 多租户管理、ACL 与隐私 API

Account/User/Peer 多租户管理、资源 ACL 访问控制与隐私配置的 HTTP API 参考。

---

## 多租户

Admin API 用于多租户环境下的账户、用户和用户组管理。包括工作区（account）的创建与删除、用户注册与移除、用户组成员、角色变更、API Key 重新生成。

该 API 适用于 `api_key` 和 `trusted` 两种模式下的管理链路：
- 在 `api_key` 模式下，角色始终从 API Key 推导。
- 在 `trusted` 模式下，普通请求仍然不依赖 user key 注册流程；当请求 `/api/v1/admin/*` 并携带已配置的 `root_api_key` 时，受信上游会按 ROOT 授权。

对于 `/api/v1/admin/*`，`trusted` 模式允许不携带显式身份头；也允许携带与 URL 中 account/user 匹配的目标身份头。只要部署级 `root_api_key` 校验通过，这类请求都会按 ROOT 处理。普通 trusted 数据 API 的身份和角色仍然来自 `X-OpenViking-Account` + `X-OpenViking-User`。

### 角色与权限

| 角色 | 说明 |
|------|------|
| ROOT | 系统管理员，拥有全部权限 |
| ADMIN | 工作区管理员，管理本 account 内的用户 |
| USER | 普通用户 |
| GLOBAL | Account 范围的专用数据面身份，通常由 agent 使用；只能由 ROOT 创建、销毁和修改，其他角色只能感知其存在 |

| 操作 | ROOT | ADMIN | USER | GLOBAL |
|------|------|-------|------|--------|
| 创建/删除工作区 | Y | N | N | N |
| 列出工作区 | Y | N | N | N |
| 列出用户 | Y | Y（本 account） | Y（本 account） | N |
| 注册/移除用户 | Y | Y（本 account） | N | N |
| 创建 GLOBAL 身份 | Y | N | N | N |
| 查看 GLOBAL 身份存在 | Y | Y（本 account） | Y（本 account） | Y（自身） |
| 销毁/轮换 GLOBAL、变更其用户组 | Y | N | N | N |
| 将现有角色与 GLOBAL 相互转换 | N | N | N | N |
| 管理用户组和成员 | Y | Y（本 account） | N | N |
| 读取/修改 User settings | Y | Y（本 account，非 GLOBAL） | Y（自身） | N |
| 重新生成 User Key（仅 API Key 模式） | Y | Y（本 account） | Y（自身密钥） | N |
| 在 USER 与 ADMIN 之间变更用户角色 | Y | Y（本 account） | N | N |

### CLI `--sudo` 选项

使用 `ov` CLI 执行需要 ROOT 权限的管理操作时，可以使用 `--sudo` 选项。该选项会使用配置文件 `~/.openviking/ovcli.conf` 中的 `root_api_key` 而非普通 `api_key`。

#### 配置要求

在 `~/.openviking/ovcli.conf` 中配置 `root_api_key`：

```json
{
  "url": "http://localhost:1933",
  "api_key": "alice-user-key",
  "root_api_key": "your-root-api-key"
}
```

#### 支持 `--sudo` 的命令

- `ov --sudo admin` - 账户和用户管理
- `ov --sudo system` - 系统工具命令
- `ov --sudo reindex` - 重建索引
- `ov --sudo task status/list` - 查询 root/system 后台任务，例如账号删除任务

#### 使用限制

- `--sudo` 仅适用于上面的命令，用于普通数据命令会报错
- 必须配置 `root_api_key` 才能使用 `--sudo`

### 账号内冻结列表

管理员可以为本 account 的普通 USER（包括以 USER 身份运行的 agent）维护独立的冻结文件列表，每个 user 最多十条。配置按 user 持久保存，读写和配额校验只处理目标 user 的列表。操作只读写授权元信息，不读取目标文件，也不授予管理员读取该 user 数据的权限。

```bash
ov admin freeze-file acme agent-a skills/example/SKILL.md
ov admin frozen-file-status acme agent-a skills/example/SKILL.md
ov admin unfreeze-file acme agent-a skills/example/SKILL.md
```

这三个 CLI 命令也接受 `viking://user/agent-a/skills/example/SKILL.md` 这样的完整 user URI，自动转换为相对路径。URI 中的 user 必须与命令的 `user-id` 一致，否则 CLI 会报错。转换保留原始路径，不解码转义或消除 `..`；服务端继续校验相对路径。

ROOT 可以使用 `--sudo` 管理指定 account。普通 USER 和 GLOBAL 无权管理冻结列表；新增冻结只允许 USER 目标。服务端接收的路径相对于目标 user 根目录，采用 GLOBAL 的严格字面路径语法：不支持通配符、URI、编码转义、`..` 或内部存储文件名，单段不得超过 255 字节。匹配、状态查询和解冻均区分大小写：`a.md` 和 `A.md` 是独立条目。

冻结路径可以尚不存在。状态仅表示路径是否在目标 user 的冻结列表中，不暴露文件存在性、内容、大小或摘要。重复冻结、解冻是幂等的；目标 user 变更角色后仍可解冻；删除 user 时一并清除其冻结配置。

写入、追加、删除、移动、覆盖、后台写入和版本恢复按实际目标路径的所属 user 检查冻结列表。管理员跨 user 操作同样检查目标 user；覆盖多个 user 根目录的递归操作检查全部受影响的规则。删除或移动包含冻结路径的目录、向与冻结路径相交的目标子树复制也会拒绝。读取权限保持原样；解冻不会授予原本没有的权限。业务租约、`bypass_acl` 和关闭自动 PathLock 都不能解除这层保护。经授权的身份注销通过专用清理任务删除该 user 的全部数据，包括冻结文件。

GLOBAL 和 frozen 策略由 `UserDataPolicyService` 分别按需加载，共用 600 秒 TTL 和最多 10,000 个策略快照的 FIFO 缓存。冻结列表（包括空列表）按 `(account_id, user_id)` 缓存；普通读取和鉴权不加载冻结规则。FileStore 将 `frozen_files` 字段保存在现有 `users.json` 的用户记录中，SQL provider 使用用户行，存储 provider 不再维护独立的冻结策略缓存。当前实例的冻结/解冻尝试清除目标用户的冻结快照，身份删除完成后清除其策略；其他实例可能保留缓存规则直到过期。缓存命中不读取后端，也不延长有效期。后端读取失败或冻结元数据无效时会阻止写入，不会被解释为空列表。

| 方法 | 路径 | 参数 |
|------|------|------|
| GET | `/api/v1/admin/accounts/{account_id}/users/{user_id}/frozen-file?path={path}` | 必填 query: `path` |
| PUT | `/api/v1/admin/accounts/{account_id}/users/{user_id}/frozen-file` | JSON: `{"path":"skills/example/SKILL.md","frozen":true}` |

响应 `result` 包含 `account_id`、`user_id`、`path`、`frozen`。该状态与 `stat.isLocked` 的短期并发租约状态独立。变更被拒绝时返回 `PERMISSION_DENIED`，`details.reason` 为 `admin_file_frozen`。

MySQL/PostgreSQL 部署需在升级运行时启动前执行一次 `openviking/server/account_stores/sql/changes/0002_user_frozen_files.sql`。新建 MySQL 库先执行 `sql/init.sql`，再按顺序执行 `sql/changes/` 中的迁移；新建 PostgreSQL 库先执行 `sql/postgres/init.sql`，再执行 `0002_user_frozen_files.sql`（之前的列表索引已在 PostgreSQL 初始化 SQL 中）。已有库只执行尚未应用的迁移。开源与商业部署均需在现有 DBA/部署流程中记录该迁移，运行时不自动加列。外部账号存储 provider 需要实现对应元信息能力后才能使用管理命令。

### 用户组

用户组属于单个 account，用于通过一个 ACL principal 授权多个用户。`group_id` 由调用者创建时指定，使用与 `user_id` 相同的标识符规则，是 account 内唯一且稳定的标识；不存在单独的组名。组内只能加入当前 account 已存在的用户，不支持嵌套组。

成员关系由服务端加入每次请求的 `RequestContext.group_ids`。添加或移除成员从下一次请求开始生效，不重写资源 ACL 或 context 记录。用户被删除时会自动退出所有组。无论组是否为空，都可以直接删除；删除组会移除该组的全部成员关系，保留用户及其凭证，也不重写资源 ACL 或 context 记录。

| 方法 | 路径 | 说明 |
|------|------|------|
| POST | `/api/v1/admin/accounts/{account_id}/groups` | 创建空组，请求体为 `{"group_id":"engineering"}` |
| GET | `/api/v1/admin/accounts/{account_id}/groups` | 列出组 |
| DELETE | `/api/v1/admin/accounts/{account_id}/groups/{group_id}` | 删除组及其全部成员关系，允许组内仍有成员 |
| GET | `/api/v1/admin/accounts/{account_id}/groups/{group_id}/members` | 列出成员 |
| PUT | `/api/v1/admin/accounts/{account_id}/groups/{group_id}/members` | 按 JSON 请求体 `{"user_ids": [...]}`（1–1000 个已有用户）原子地添加成员；已是成员的用户会跳过，结果为 `added=true` |
| DELETE | `/api/v1/admin/accounts/{account_id}/groups/{group_id}/members` | 按 JSON 请求体 `{"user_ids": [...]}`（1–1000 个用户 ID）原子地移除成员；至少移除一个成员关系时返回 `removed=true`，否则返回 `removed=false` |

```bash
ov --sudo admin create-group acme engineering
ov --sudo admin add-group-member acme engineering alice
ov acl grant viking://resources/project-a \
  --principal group:engineering --level read
ov --sudo admin remove-group-member acme engineering alice
ov --sudo admin delete-group acme engineering
```

通过 HTTP 移除成员时，在请求体中传入用户 ID：

```bash
curl -X DELETE http://localhost:1933/api/v1/admin/accounts/acme/groups/engineering/members \
  -H "X-API-Key: your-admin-api-key" \
  -H "Content-Type: application/json" \
  -d '{"user_ids": ["alice", "bob"]}'
```

要直接删除仍有成员的组，可调用 `DELETE /api/v1/admin/accounts/acme/groups/engineering`。

Python SDK 提供对应的 `admin_create_group`、`admin_list_groups`、`admin_list_group_members`、`admin_add_group_member`、`admin_remove_group_member` 和 `admin_delete_group`；Go SDK 使用相同名称的 PascalCase 方法。

#### metric_inventory

流式导出供离线报表使用的元数据清单。即使只扫描一个账号，也要求 **ROOT** 认证。清单包含账号作用域、用户标识与角色、文件元数据、技能元数据及向量记录元数据；不包含文件正文、向量值或凭证。

**HTTP API**

```http
GET /api/v1/admin/metric-inventory?account_id=acme&page_size=500
X-API-Key: your-root-api-key
```

| 查询参数     | 类型    | 默认值 | 说明                                                     |
| ------------ | ------- | ------ | -------------------------------------------------------- |
| `account_id` | string  | 不传   | 可选的完整账号 ID；不传时扫描所有已注册账号。            |
| `page_size`  | integer | `500`  | 内部扫描批次大小，范围 `1` 至 `1000`，不限制导出总行数。 |

响应为流式 `application/x-ndjson`，每行一个 JSON 对象，不使用常规的 `status` / `result` 包装。每个对象带有 `event_name`，其值为 `inventory_scope`、`inventory_user`、`inventory_file`、`inventory_skill`、`inventory_vector_record`，或最终的 `inventory_batch_end` 标记。

```bash
curl --no-buffer 'http://localhost:1933/api/v1/admin/metric-inventory?account_id=acme&page_size=500' \
  -H 'X-API-Key: your-root-api-key'
```

最后一行说明扫描是否完成：

```json
{
  "event_name": "inventory_batch_end",
  "status": "complete",
  "row_count": 0,
  "scan_started_at": 1794268800000,
  "scan_finished_at": 1794268800010,
  "consistency": "scan_window"
}
```

以上标记仅为示例。导出描述一个扫描时间窗口，不是原子快照；`row_count` 为最终标记之前已输出的行数。扫描失败（包括指定的 `account_id` 不存在）时，最终标记的 `status` 为 `"failed"`，且没有 `consistency` 字段。开始流式响应后，仅有 HTTP 成功状态不足以证明扫描完整；消费方必须收到最终 `complete` 标记，才能替换现有清单。缺失最终标记或收到失败标记均表示导出不完整。

#### account / user 存在性查询

创建 Account/User 前可用两个精确判存接口替代“列出后本地比对”。二者都命中内存注册表，时间复杂度 O(1)，且只返回无凭据信息；开启 `server.api_key_watch_enabled` 时直接读内存，关闭时会回退读取持久化的注册表。

**查询单个 Account（仅 ROOT）**

```
GET /api/v1/admin/accounts/{account_id}
```

命中返回该 Account 的无凭据元数据；不存在返回 404。

```bash
curl "http://localhost:1933/api/v1/admin/accounts/team-a" \
  -H "X-API-Key: <root-key>"
```

```json
{
  "status": "ok",
  "result": {
    "account_id": "team-a",
    "created_at": "2026-10-20T03:00:00Z",
    "user_count": 2,
    "status": "active"
  }
}
```

`status` 为 `deleting` 时附带 `task_id`。响应不包含 `api_key`、`user_key`、`key_prefix` 或 `seed`。

**查询单个 User 的成员信息（ROOT 或本 Account 的 ADMIN）**

```
GET /api/v1/admin/accounts/{account_id}/users/{user_id}
```

点读单个用户，仅返回无凭据的成员信息，刻意不复用任何会返回凭据的 user 读取形态：

```bash
curl "http://localhost:1933/api/v1/admin/accounts/team-a/users/alice" \
  -H "X-API-Key: <root-key>"
```

```json
{ "status": "ok", "result": { "user_id": "alice", "role": "admin" } }
```

返回仅含 `user_id` 与 `role`，**不包含** `api_key` 或 `key_prefix`。用户不存在返回 404。ADMIN 只能查询自己所属的 Account，跨 Account 返回 403。创建前的判重可据此进行；并发唯一性仍由创建时的写入冲突（`ALREADY_EXISTS`）兜底。

#### get_agent_evolution_status

返回调用方所属 account 的 Agent 进化实时状态。ROOT 操作已配置的默认
account，ADMIN 仅操作自己所属的 account。

**HTTP API**

```
GET /api/v1/admin/agent-evolution
```

```bash
curl http://localhost:1933/api/v1/admin/agent-evolution \
  -H "X-API-Key: <root-key>"
```

**响应示例**

```json
{
  "status": "ok",
  "result": {
    "enabled": false,
    "account_id": "default"
  }
}
```

`enabled` 依次解析 Account 运行时覆盖、Cluster 运行时覆盖，以及
`server.agent_evolution.enabled` 提供的启动值。

现有接口本版本继续作为 deprecated 兼容适配器保留，计划下个版本移除。
新调用使用 Account configuration；SDK 不再提供该旧接口的方法。

```http
PUT /api/v1/admin/agent-evolution
Content-Type: application/json

{"enabled": true}
```

#### account_settings

该接口已 deprecated，本版本继续兼容，计划下个版本移除。
ROOT 可管理任意 account，ADMIN 仅可管理自己所属的 account。
接口保留原有 ACL 与 Agent Evolution 请求和响应语义：

```http
GET /api/v1/admin/accounts/{account_id}/settings
PATCH /api/v1/admin/accounts/{account_id}/settings
Content-Type: application/json

{
  "agent_evolution": {"enabled": true},
  "acl": {"enabled": true}
}
```

字段缺失或为 `null` 都表示不修改；传入对象则整体设置对应存量配置段，
空 ACL 对象表示 `enabled=false`。新接入方应使用下述 configuration 接口。

`acl.enabled` 默认为 `false`。关闭时，共享资源按原有规则完全共享，不执行 ACL
鉴权。开启后，账号内新增共享资源会写入 ACL，并对带 ACL 的共享资源执行鉴权；
已有且未设置 ACL 的内容不会迁移或改权。重新关闭后，已有 ACL 也不再参与访问判断。

CLI 已改为调用 Account configuration：

```bash
ov --sudo admin set-account-settings acme --acl-enabled true
```

覆盖已有配置前，内核会先备份到
`/local/{account_id}/_system/setting.backup.json`。

#### account_memory_templates

ROOT 可管理任意 Account；ADMIN 仅可管理自己 Account 的模板；普通 User 无权调用。
权限按管理员角色判断，不按 User 是否叫 `default` 判断。

| 方法 | 路径 | 用途 |
|------|------|------|
| GET | `/api/v1/admin/accounts/{account_id}/memory-templates` | 列出四类开放模板、完整默认值及生效值 |
| GET | `/api/v1/admin/accounts/{account_id}/memory-templates/{memory_type}` | 查询单个模板 |
| PUT | `/api/v1/admin/accounts/{account_id}/memory-templates/{memory_type}` | 补齐并发布单个模板 |
| DELETE | `/api/v1/admin/accounts/{account_id}/memory-templates/{memory_type}` | 删除该模板覆盖，恢复部署默认值 |

保留已有自定义内容并更新模板时，按以下步骤操作：

1. GET 目标模板，取出 `effective` 对象。
2. 修改允许编辑的说明或 `content_template`，再 PUT 整个对象。省略的配置会恢复部署默认值。
3. 核对返回的 `status` 和 `effective`。后续开始的抽取使用新模板，已有记忆不会立即重写。

需要恢复该类型的部署默认值时，调用 DELETE。

内核接收原有 Memory YAML 结构对应的 JSON 对象，并在接口层强制校验以下白名单。
仅开放下列四类模板；Experience、Cases、Trajectories 等其他类型不开放查询或编辑，
不支持通过接口新增、删除或重命名 Memory Type。DELETE 仅移除自定义覆盖，不删除模板类型。

| 模板 | 可编辑项 | 用途 |
|------|----------|------|
| `profile` | `description`；`fields.content.description` | 稳定身份、背景和工作方式的抽取说明；正文内容、语言、Markdown 结构、长度和更新时间要求 |
| `events` | `description`；`fields.event_name.description`、`fields.summary.description`；`content_template` | 事件范围、原子性与排除项；名称语言、粒度和格式；摘要事实、日期和语言；Summary、时间、ChatLog 的标题、顺序和展示方式 |
| `preferences` | `description`；`fields.topic.description`、`fields.content.description` | 偏好、习惯、反感及与 Profile/Event 的边界；主题粒度、语言和命名；正文语义、条目和 Markdown 要求 |
| `entities` | `description`；`fields.category.description`、`fields.name.description`、`fields.content.description` | 实体与关系范围；分类法、语言和粒度；实体命名；卡片事实、章节、语言和长度 |

表中 `fields.<name>.description` 表示在 `fields` 数组中按 `name` 定位并修改
`description`，不是替换整个字段。JSON 属性名统一小写（`description`，不是
`Description`）。Profile 的 `fields.content` 仅开放其 description，不开放字段本身。

除白名单说明文字和 Events 正文模板外，所有配置均锁定为部署默认值，包括：
`memory_type`、`enabled`、`operation_mode`、`stage`、`peer_enabled`、
`directory`、`filename_template`、所有字段的名称/类型/`merge_op`/`init_value`、
`embedding_template` 和 `overview_template`，以及未开放的字段说明。
例如 Profile 保留 `profile.md` 和 content 的 `merge_op=patch`；Events 保留
`add_only` 以及 `goal/ranges` 的说明。
Profile、Preferences、Entities 不开放 `content_template`。
改写 topic/category/name/event_name 的生成说明仍可能间接影响未来的目录或文件名，
但不允许修改目录/文件名模板本身。

例如，仅修改类型说明：

```bash
curl -X PUT "$OV_ENDPOINT/api/v1/admin/accounts/acme/memory-templates/profile" \
  -H "X-API-Key: $OV_ADMIN_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"description":"只记住业务相关事实，用简洁的中文描述。"}'
```

PUT 从**部署默认模板**补齐未传入的配置，不从上一次 Account 自定义值补齐，最终保存
**完整 YAML 模板**。`fields` 按已有字段名合并，只覆盖白名单允许的说明文字，
未传入的字段和属性全部保留默认值；不能新增、删除或重命名字段，提交空列表不会删除字段。
完整 GET `effective` 对象可以回传：锁定字段值与默认值相同则接受，任何锁定值变更、
未知配置项、未知字段或重复字段名均返回 `INVALID_ARGUMENT`，当前生效文件不变。
若仅调整一个 description 且需保留其他自定义内容，应先 GET，修改 `effective` 对象后
整体 PUT。补齐并校验后的完整配置若与部署默认值完全一致（不含发布时间元数据），
PUT 会移除该类型的自定义覆盖，返回 `status=system_default`、`updated_at=null`。
这包括提交空对象、原样提交默认表单，以及在编辑页逐项恢复默认后保存；只要还有任意配置
不同，就继续返回 `custom`。比较不忽略说明或正文中的空格、换行等内容差异。
移除覆盖后，后续抽取跟随部署默认模板；此前已取得的抽取快照不变。
DELETE 始终移除该类型的覆盖；重复 PUT 默认配置或 DELETE 都是幂等的。

返回包含 `memory_type`、`status`（`system_default` / `custom`）、
`updated_at`（UTC 发布时间，默认状态为 null），以及完整的 `defaults` / `effective`。
对象使用 YAML 字段名，例如 `fields[].type`。列表接口返回 `result.account_id` 和
`result.templates`；单模板操作返回 `result.account_id` 及上述模板结果。

::: details 发布、存储与并发抽取的处理方式

按 Account、按模板独立存储：

```text
viking://system/memory/memory_templates/custom/
  profile.yaml
  preferences.yaml
  events.yaml
  ...
```

仅发布自定义时创建对应文件。文件包含完整 Schema 和内部 `_updated_at` 时间戳，
不再使用集中式 `memory_templates.json`。更新和重置不生成可见备份，并会清理旧版本遗留的
`{type}.yaml.backup`。
读写经过 AGFS，沿用当前部署的加密和存储配置，不能直接编辑加密后的底层文件。
不修改 Account 的 `setting.json` 或 User 的 `user_config.json`。
个人版使用默认 Account；企业版使用指定 Account，内核不区分两套文件结构。

读取优先使用上述新路径；仅当新文件不存在时，才兼容读取旧路径
`/local/{account_id}/_system/memory_templates/{type}.yaml`。读取不会迁移或改写文件。
如果优先级更高的文件损坏，不会静默回退到低优先级文件或部署默认。

模板读取不加锁。发布先在同目录写完唯一临时文件，再通过 AGFS 切换到正式路径：
LocalFS 使用文件重命名，S3 使用完整对象复制替换目标后再删除临时对象，不先删除目标。
读者允许看到完整旧版或新版；首次发布之前、恢复默认之后读取部署默认值，不读取临时文件。
这是单文件发布语义，不保证一次列表/Registry 读取中的所有模板来自同一发布时刻。
发布与 DELETE 仍使用跨进程写锁；发布锁同时覆盖新路径、旧路径、遗留 backup 路径和临时路径。
PUT 只发布到新路径，确认发布成功后再删除旧文件；DELETE 先删除旧文件，再删除新文件，
防止旧配置重新生效。
显式 PUT/DELETE 可替换或清理损坏文件。锁冲突采用零等待尝试和
协程退避，最多等待 10 秒，避免锁等待占满执行后续 I/O 的默认线程池。
临时写入失败不修改当前文件；切换后临时文件清理失败只记警告，不覆盖回滚已发布版本。
若切换返回错误，会核验目标内容：确认已发布则保留新版本；无法确认则返回错误且不盲目回滚，调用方可 GET 确认状态。
取消等待锁的请求会停止重试；已下发的 native 操作不能强行中断，会完成收尾并释放锁后再传播取消。
因此取消已开始发布的请求不保证撤销发布。进程异常退出或清理失败可能留下 `.tmp` 文件，但读取不会使用它们。

普通 Session 记忆抽取在筛选 Schema 和初始化记忆文件之前读取 Account 模板。
同一份 Registry 快照贯穿模型抽取、补丁合并和记忆文件更新；发布新模板不改变已开始
抽取的快照。流式更新直接比较当前记忆类型的 Schema 值（含渲染模式），不比较整个
Registry；无关类型变更不会触发拆批。不同 Schema 分开合并、渲染；若这些组在补丁
合并前或合并后指向同一文件，会在应用该合并批次的任何记忆操作前抛出冲突。
此时需按当前模板和文件内容重新抽取后再重试，不能直接重放旧 patch。
这是冲突提前报错，不是自动 rebase，也不是整个 Commit 的原子事务；其他记忆类型
或 append-only 路径可能已经完成写入。排队任务按**抽取开始时**取值，
不是按 HTTP Commit 受理时间取值。同一 Account 下符合记忆策略的 User/Peer 共用模板，
不同 Account 不串用，也不修改共享的部署 Registry。发布或恢复默认不会主动重写历史
记忆，后续 Commit 可按生效规则更新已有记忆。

:::

白名单内提交的说明和正文模板必须是非空字符串；单文件序列化后不超过 1 MiB。
`description`（类型说明及 `fields[].description`）统一支持受限 Jinja，不因来自部署默认值或账户覆盖而改变规则，不再记录或检查说明来源标志。
仅开放已有上下文中的 `language`，不开放正文变量、`extract_context` 或任意对象。语法复用下节受限正文的条件、局部变量、有界字面量循环、安全字符串方法、白名单字符串过滤器及测试；不支持任意调用。
例如已有 Schema 渲染上下文提供 `language=en` 时，<code v-pre>请使用 {{ language.upper() }}。</code> 会展开为 `请使用 EN。`，用户修改文字不会让变量停止展开。
渲染使用调用路径传入的语言，Python 和 JSON 协议均使用该上下文渲染字段说明。缺失语言时保留原来的 undefined/空字符串行为，可用 `language or '中文'` 提供回退；上下文值中的 Jinja 不会被递归执行。
越界的自定义表达式在保存前拒绝，已保存说明在抽取加载时重新校验；部署说明渲染也受同样限制，已有部署若使用白名单外语法，需要调整，不能凭来源绕过限制。
每条说明最多 2048 个 AST 节点，渲染结果最多 1 MiB。正文 `content_template` 的变量、源码大小及默认正文兼容规则仍按下节处理。
每个可编辑 `description` 最多 50,000 个 Unicode 码点，按提交的原文计数，包含空格、换行和模板样式的文字，不按 UTF-8 字节或渲染后的长度计数。各说明独立计数，不合并计算；整个配置仍受 1 MiB 上限约束。超过上限返回 400，不修改当前配置。
发布不调用 LLM。存储错误或文件损坏明确报错，不伪装成系统默认。这些接口暂无 SDK/CLI 封装，读取、发布和恢复模板均使用 HTTP API。

##### content_template 的编辑与执行边界

以下受限规则仅用于与当前部署默认正文不同的账户自定义正文。发布和抽取加载时，
服务器将完整 `content_template` 字符串与自己加载的部署默认值比较；完全相同时，
沿用原部署渲染器及其过滤器、helper，不采信客户端或持久化文件中的“可信”标记。
因此，仅改 description、空 PUT、正文未变的 GET `effective` → PUT 都不要求迁移默认正文。
账户覆盖仍可显示 `status=custom`，但正文走继承路径。内置 Events YAML 及其原有日期表达式不变。

比较是精确字符串比较，包含空白字符；修改过的正文即使以默认模板为基础，也必须通过受限校验。
部署默认值后续变更时，下次抽取加载会重新比较，旧账户文件不会永久保留信任。
不再匹配且超出白名单的正文需重新发布或恢复默认后才能参与提取；已开始的提取仍保留原快照。

正文模板用于将已抽取/合并的字段组织为 Markdown，不是抽取 Prompt。
允许修改标题、顺序、固定文案，按条件显示/隐藏字段。不要求保留默认标题或输出全部字段；
但隐藏字段不等于停止抽取/删除该字段，也不会删除原始 Session 或系统保存的字段元数据。
Events 的默认 embedding 模板引用正文，因此正文变化也可能影响后续检索输入。
路径、文件名、字段定义、merge_op 仍锁定。

| 类型 | 正文中可引用的字段 |
| --- | --- |
| events | event_name、goal、summary、ranges |

`language` 属于说明模板的变量，不属于上述正文变量。
正文不要引用其他 Account/User、请求上下文或任意 Python 对象。
仅 Events 可调用以下 `extract_context` 只读方法（位置参数）：

- `get_resource_event_content(ranges, summary)`：资源添加事件正文；非资源事件为空。
- `get_first_message_time_from_ranges(ranges)`：第一条来源消息日期。
- `get_first_message_time_with_weekday_from_ranges(ranges)`：日期及星期。
- `get_event_content(ranges, summary[, ratio_threshold])`：按已有逻辑选择 ChatLog/摘要；省略阈值为 0.2，显式 0 表示存在原文时优先原文。
- `get_year(ranges)`、`get_month(ranges)`、`get_day(ranges)`：来源日期分量。

首个参数可使用统一语法白名单内的表达式，包括局部变量、条件表达式及允许的过滤器链。
每次实际调用方法前，参数求值结果必须是普通字符串，且与当前记忆原始 `ranges` 完全相等，或为空字符串（不读取来源消息）。
例如 `ranges | default('') | trim` 在结果未改变时可用；也可先 `{% set selected = ranges %}`，再调用 `get_year(selected)`。
比较范围时不做归一化；缺失字段本来就会传入空字符串。发布时仅校验语法，不执行方法；改变范围或传入非字符串会在实际渲染时返回 `content_template: invalid_ranges`，在方法读取消息前拒绝，并停止该次记忆文件写入。
阈值只能为 0～1 的数字字面量。
允许去掉 ChatLog 或资源事件分支，但去掉后不再自动展示这些正文/资源链接；原始 Session 仍保留。

支持的 Jinja 子集：

- `if/elif/else`、比较/布尔条件、`set` 局部变量（不能覆盖内置字段、extract_context、loop）。
- `for` 遍历模板中显式写出的列表/元组，最多 32 项；支持标题/字段二元组和 `loop.index/index0/first/last/length`。不支持嵌套/递归循环、range() 或遍历消息/长字符串。
- 字符串方法：`.upper()`、`.lower()`、`.strip()`，均不接受位置参数或关键字参数。可用于字符串字段、局部变量、字面量、Events 白名单方法返回的字符串，并支持链式调用，例如 `summary.strip().upper()`。
- 方法语法与部署模板一致，但账户正文只开放上述少数方法；读取属性前先检查接收者必须是普通字符串，其他对象（包括字符串子类）的同名方法/属性不能借此被调用。也不允许只取出方法引用、保存后再调用。
- 字符串过滤器：`| upper`、`| lower`、`| trim`，分别等价于 `.upper()`、`.lower()`、`.strip()`。同样只接受普通字符串，不接受位置参数或关键字参数。支持链式调用及与方法混用，例如 `summary | trim | upper` 或 `summary.strip() | upper`。
- `default` 过滤器：支持无参数或一个字符串字面量，例如 `| default` / `| default()` / `| default('N/A')`。只替换未定义值，不替换空字符串或 `None`，与内置 Events 模板保持一致。接收者仅允许普通字符串、`None` 或未定义值，不转换任意对象；不支持第二个布尔参数、关键字参数或展开／动态参数。空值回退使用 `summary or '待补充'` 或条件表达式。
- 其他过滤器仍不支持，包括 `| length`、`| d(...)`、`| attr(...)`。
- 测试：`defined`、`undefined`、`none`、`string`。
- 不支持模板导入/继承、宏、任意函数/对象属性访问、下标访问、算术或字符串倍增/拼接。不能注入系统保留的 `<!-- MEMORY_FIELDS ... -->` 元数据。

模板 UTF-8 大小 ≤ 64 KiB，AST 节点 ≤ 2048，渲染正文 ≤ 1 MiB（不含系统追加元数据）。
与部署默认值不同的 Account 正文在发布时和抽取加载时验证，运行时使用受限 Jinja 环境，只提供白名单字段/方法。
内置 Events 正文也满足受限语法；仅修改标题、末尾换行或 CRLF 换行后仍可校验发布。这些改动不会绕过校验，也不会被标记为部署原样正文。
受限路径渲染失败会报告错误并停止该次文件写入，不走旧的空正文 fallback。
原样继承的正文继续使用部署渲染器，包括原有错误/fallback 语义，不受上述受限渲染器的源码、AST、正文输出上限约束；
完整账户 YAML 仍受 1 MiB 上限约束。
这些保护不代替 Worker 的 CPU/内存配额，也不评估记忆效果或做前端 Markdown/HTML 安全过滤。
说明与受限正文复用语法沙箱，但可用变量及源码大小限制不同。

校验失败返回 `INVALID_ARGUMENT`，`error.details` 含 `field=description`、`fields.<name>.description` 或 `content_template`、受控 `reason` 和可用时的 `line`。
失败不修改当前发布配置。此前保存的、结构有效但使用不支持 Jinja 的模板仍可读取、重新发布或恢复默认；
不会绕过新规则继续执行，抽取加载时提示修复。损坏 YAML 仍明确报错。

示例：以下 `events` 的 PUT 请求体只展示事件名称和摘要，不输出 ChatLog：

```json
{"content_template": "# {{ event_name.strip() }}\n\n## 事件摘要\n{{ summary.strip() or '待补充' }}"}
```

#### Runtime Configuration

ROOT 可管理 Cluster 配置和任意 Account 配置；ADMIN 只能管理所属账号的 Account 层。

```http
GET /api/v1/admin/configuration
PATCH /api/v1/admin/configuration

GET /api/v1/admin/accounts/{account_id}/configuration
PATCH /api/v1/admin/accounts/{account_id}/configuration
Content-Type: application/json

{"settings": {"agent_evolution": {"enabled": true}}}
```

Cluster 的 `settings` 返回显式运行时设置。Account 的 GET/PATCH 响应在显式
设置之外，始终包含 `settings.agent_evolution.enabled`，其值按 Account 覆盖、
Cluster 运行时覆盖、启动默认值解析。其他字段不补全默认值；读取不会写入配置。
PATCH 为三态语义：字段缺失表示不修改，`null` 表示删除当前层配置，具体值表示更新。
删除 Account 的 `agent_evolution` 覆盖后，响应立即返回重新解析出的生效开关值。

当前 Cluster 运行时配置面仅包含 `agent_evolution`。Account 配置面包含
`output_language_override`、`memory`、`feishu`、`parser_api`、`agent_evolution`、`github`、`acl`、`vlm` 和 `query_planner`，
这些配置均可动态修改。Account 的
`vlm`、`query_planner`、`embedding`、`vectordb` 和 `parser_api` 仅 ROOT 可读写，ADMIN 的读取
响应过滤这些配置，写入请求在读取配置前拒绝。每段已配置的 `vlm` 或
`query_planner` 都必须包含 `model` 和非空 `credentials` 数组，`timeout` 可选。
Account `memory` 仅开放 `extraction_enabled`。
Account `parser_api` 必须包含非空白 `api_key`；ADMIN 修改该段（包括 `null`）均被拒绝。
`vectordb` 只能随 Account 创建时的 `settings` 提交，创建后包括 ROOT 在内均不可
新增、修改或重置。Cluster 的 `embedding`、`vlm`、`query_planner`、
`memory`、`feishu`、存储、解析器和检索配置没有声明为运行时字段，因此仍然只能
在启动配置中修改。

Account `embedding` 和 `vectordb` 使用独立白名单模型。Account 与 Cluster
配置分别发布，向量配置解析器按业务规则应用 Cluster 默认值。模型服务的连接字段
只允许出现在 `credentials` 中，数组整体替换完整服务绑定，不能拼接 Cluster
连接或鉴权字段。每组凭证必须独立提供 `provider` 和必需的连接、鉴权参数；
凭证未设置 `model` 时可以使用有效外层 `model`。VectorDB 不开放本地路径、
cuVS 调优和自定义适配器参数。

存量 Account 可 PATCH 完整的模型凭证与部署绑定、重试、并发、故障回切和熔断参数。
将 `max_retries` 等可选运行参数设为 `null`，会从 Account 配置删除该值，
随后由向量配置解析器应用 Cluster 默认值；已配置模型模式中的必需凭证不能删除。
外层模型身份、模式、`dimension`、`input`、`query_param`、`document_param`、
`version`、`text_source` 和 `max_input_tokens` 为创建期字段。
`credentials` 之外的 provider 字段、`batch_size`、`encoding_format`、`extra_body`、
本地模型路径、融合/视频参数和 `allow_metadata_override` 不在 Account API 范围内。
每次更新都在持久化前联合校验有效 Embedding 和 VectorDB，失败保留原配置。

显式 `embedding: {}` 表示未声明 Account 模型模式或运行策略。
作为 PATCH 提交时，`{}` 会与现有配置合并，不会清空已有值。未配置 Account
模型模式时使用 Cluster 模型绑定。显式 Account VectorDB 配置会替换 Cluster
的连接与鉴权字段，即使后端类型相同也不会拼接；仅支持 `http`、`volcengine`、
`vikingdb` 远端后端。

```json
{"settings":{"embedding":{"dense":{"credentials":[{"provider":"openai","model":"compatible-deployment","api_base":"https://embedding.example/v1","api_key":"account-key"}]}}}}
```

查询、队列写入、Reindex 和 OVPack 都使用目标 Account 配置，ROOT 也遵守此规则。
服务端点更新作用于后续 Embedding 调用，在途调用安全完成。调用方负责保证模型空间兼容：
维度相同不能证明权重相同，本功能不会自动重建历史向量。远端集合、索引和授权由
外部控制面创建，运行失败不会切换到其他 Account 或 Cluster 向量库。

Account 与 Cluster 配置分别存储。Agent Evolution 仅为兼容旧行为保留已废弃的
Cluster 整段回退。Feishu 默认值由 Feishu 业务代码解析：Account 未设置
Feishu 时使用完整 Cluster 配置；一旦设置，`app_id`、`app_secret`、
`max_rows_per_sheet`、`max_records_per_table`、`download_images` 和
`request_timeout` 来自 Account 配置或 Feishu 默认值，只有 `domain` 仍由
Cluster 管理。GitHub 和 ACL 不回退到 Cluster。

Account 未配置 VLM 时使用 Cluster VLM。Account 已配置时，
模型身份、服务端点和凭证仅来自 Account，部分运行参数按业务规则使用 Cluster
配置。Account 设置 `timeout` 时覆盖 Cluster 的值，未设置或重置后使用 Cluster
的值。清除 Account VLM 时，Cluster VLM 必须有效。
Query Planner 的选择顺序为 Account `query_planner`、Account `vlm`、
Cluster `query_planner`、Cluster `vlm`；这是 VLM 业务规则，不是配置框架的隐式继承。

PATCH 会先做结构校验，再构造合并后的配置：未知路径和运行时配置面之外的字段会被拒绝。
对象递归合并，数组整体替换；嵌套 null 只删除对应叶子。删除整个对象覆盖需要在父路径
传 null，传空对象仍表示显式空对象。

两个 GET 接口只返回目标作用域持久化的配置，不返回业务解析后的默认值。配置持久化后会发布新配置并等待
匹配的进程内 Consumer；Consumer 失败会记录日志但不会回滚已持久化的配置，因此接口成功只表示
配置层更新成功，不保证所有派生客户端都已完成切换。配置存储和重载行为见[运行时配置来源与重载行为](../config/server.md)。

文件保存始终提交完整 `content` 和旧 `revision`。
草稿预览（`source=file&dry_run=true`）可附带 VLM/Embedding 表单 `settings`；
其他配置节通过完整文件编辑。

文件含美元符号、Windows `%VAR%` 引用或转义的美元/百分号时，读取和预览返回 `form_readonly: true`，不返回模型表单数据，并拒绝表单修改。请使用文件模式编辑原文，包括带引号和未带引号的环境变量引用。验证沿用启动时对原文展开环境变量的流程，保存不会重新序列化文档。文件校验会应用 CLI 启动参数覆盖，与重启时的处理一致。

##### 草稿模型连接测试

ROOT 可以测试草稿 VLM 或 Embedding 连接，而不保存或发布提交的配置。
这是 Studio 使用的私有接口，刻意不出现在生成的 OpenAPI schema 中，
并始终返回 `Cache-Control: no-store`。

```http
POST /api/v1/admin/configuration/test-model
Content-Type: application/json
X-API-Key: <root-api-key>
```

| 字段 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| `kind` | string | 是 | - | `vlm` 或 `embedding` |
| `config` | object | 是 | - | 待测试的草稿 provider 凭证或端点字段 |
| `fallback` | object | 否 | `{}` | 现有生效配置，用于补齐未提交的非敏感字段 |
| `thinking` | boolean | 否 | `null` | 本次 VLM 探测的 thinking 模式覆盖 |
| `mode` | string | 否 | `dense` | Embedding 模式：`dense`、`sparse` 或 `hybrid` |

```bash
curl -X POST http://localhost:1933/api/v1/admin/configuration/test-model \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-api-key>" \
  -d '{
    "kind": "vlm",
    "config": {
      "provider": "openai",
      "api_key": "draft-key"
    },
    "fallback": {
      "model": "gpt-4.1"
    }
  }'
```

**响应示例**

```json
{
  "status": "ok",
  "result": {
    "ok": true,
    "ms": 120
  }
}
```

该接口会脱敏 provider 错误，并且不会持久化提交的草稿配置。

##### 服务端重启

仅 ROOT 可以重启通过单 worker `openviking-server` CLI 启动的进程。
多 worker 和嵌入式 ASGI 启动模式不支持远程重启。

```http
POST /api/v1/admin/restart
Content-Type: application/json
X-API-Key: <root-api-key>

{"revision": "<已保存文件的版本>"}
```

`revision` 是必填的非空字符串。通过
`GET /api/v1/admin/configuration?source=file` 获取当前文件版本和重启能力；
`result.restart` 包含 `supported`、`instance_id` 和 `restarting`。
重启接口不保存配置。修改配置时，先通过
`PATCH /api/v1/admin/configuration?source=file` 提交 `content` 和旧 `revision`，
再将保存响应中的新版本提交给重启接口。

服务端接受重启前会核对当前文件版本并校验配置。
版本过期或文件无效返回 `INVALID_ARGUMENT`；启动模式不支持或文件不可读返回
`FAILED_PRECONDITION`。这些检查失败时不会请求重启。

接受请求后，在优雅关闭前返回 **HTTP 202**：

```json
{
  "status": "ok",
  "result": {
    "supported": true,
    "instance_id": "current-instance-id",
    "restarting": true
  }
}
```

CLI 等待现有请求结束，停止其管理的 Bot，再使用原解释器、启动参数、环境变量和
工作目录替换当前进程。接受重启后拒绝文件保存请求。HTTP 202 只表示请求已接受，
不代表服务已恢复；应轮询文件配置读取接口，直到 `instance_id` 改变且
`restarting` 为 false。外部依赖仍可能阻止启动。如果地址、端口或 ROOT 凭证发生
变化，需要先更新客户端连接设置再轮询。详见[服务端配置](../config/server.md)。

CLI 在接受重启前保存当前进程启动时实际加载的文件原文，作为独立的私有恢复备份
（0600，包含敏感配置）。新进程在配置加载、Bot 启动、应用初始化或监听端口时失败，
会原子恢复此前运行的配置并重新启动一次；恢复后的配置读取响应中
`result.restart.rolled_back` 为 true，Studio 会提示已回滚。
应用初始化和端口绑定成功后删除恢复备份，不对后续运行期故障自动回滚。
远程重启不能切换为多 worker；应通过部署平台执行这种变更。

恢复备份与每次保存生成的 `.studio.bak` 不同：后者仅保留上一次保存前的文件，
未必曾成功启动。自动恢复只回滚配置文件，不撤销存储或外部系统中的副作用，
也不处理启动卡死、进程被强制终止或机器故障。若重启后文件被外部修改，拒绝覆盖；
若恢复后的配置仍无法启动，不再重试，需要管理员在服务器上恢复服务。

##### Account Configuration 接口参考

Account 配置通过创建接口的 `settings` 初始化，并通过 configuration 接口读取和更新：

| 方法 | 路径 | 权限 | 返回值 |
| --- | --- | --- | --- |
| `POST` | `/api/v1/admin/accounts` | ROOT | 新 Account；可接受创建期 `settings` |
| `GET` | `/api/v1/admin/accounts/{account_id}/configuration` | ROOT；或目标 Account 的 ADMIN | Account 显式设置及生效的 `agent_evolution.enabled` |
| `PATCH` | `/api/v1/admin/accounts/{account_id}/configuration` | ROOT；或目标 Account 的 ADMIN | 更新后的设置及生效的 `agent_evolution.enabled` |

`vlm`、`query_planner`、`embedding`、`vectordb` 和 `parser_api` 是敏感基础设施配置：只有 ROOT
可以创建、读取或修改。ADMIN 对自己的 Account 调用 GET 时，响应会移除这些段；若
PATCH body 包含其中任一段，立即返回 `403 PERMISSION_DENIED`。ADMIN 也不能管理
其他 Account。所有结构或业务校验错误返回 `400 INVALID_ARGUMENT`，不存在的 Account
返回 `404 NOT_FOUND`。

创建期字段只能随 `POST /api/v1/admin/accounts` 的 `settings` 写入。创建后 PATCH
触及这些字段，包括把父对象设为 `null`，都会返回 `400 INVALID_ARGUMENT`，且不会
持久化任何部分更新。创建请求会在创建账号目录前校验 `settings`；后续 PATCH 则先合并
当前 Account 显式值，再校验完整有效配置。

**Account 解析凭证**

`settings.parser_api` 可动态修改，仅包含必填且非空白的 `api_key`。
只有 ROOT 可以读取、修改或重置：

```json
{"settings": {"parser_api": {"api_key": "<account-parser-key>"}}}
```

外部解析的上传、提交、轮询和恢复使用任务所属 Account 的 Key，运行参数仍由
Cluster `parser_api` 维护。Account 未配置该段时保留旧 Cluster Key 兼容路径。
队列保存 owner 和远端 ID，不保存凭证。一次执行保持已取得的 Key，下次执行或恢复
读取最新 Key。轮换必须保持同一远端身份并可访问已有 ID；远端失败不触发凭证回退
或重新提交。配置沿用现有配置源，开启 AGFS 文件加密时加密存储；这不加密 `ov.conf`。

**其他 Account 配置段**

除模型、向量和解析配置外，以下 `settings` object 均为动态字段，ROOT 和目标 Account 的 ADMIN
都可读写：

| 路径 | 类型和约束 | 含义 |
| --- | --- | --- |
| `acl.enabled` | boolean，默认 `false` | 是否启用该 Account 的 ACL |
| `output_language_override` | string，可选 | 生成内容的语言；缺省或 `null` 使用 Cluster，`""` 启用自动判断 |
| `memory.extraction_enabled` | boolean，section 内默认 `true` | SessionCommit 长期记忆抽取开关；`memory` 整段缺省或 `null` 使用 Cluster，显式空 section 使用 `true` |
| `agent_evolution.enabled` | boolean，默认 `false` | 是否启用 Agent Evolution；Account 未设置整个 section 时，为兼容旧行为使用完整 Cluster `agent_evolution` section |
| `github.token` | string，默认空字符串 | GitHub 访问 token；空字符串表示该 Account 未提供 token |
| `feishu.app_id` | string，可选 | Account Feishu App ID |
| `feishu.app_secret` | string，可选 | Account Feishu App Secret |
| `feishu.max_rows_per_sheet` | integer，`> 0`，可选 | 单个 Sheet 读取的最大行数 |
| `feishu.max_records_per_table` | integer，`> 0`，可选 | 单个多维表格读取的最大记录数 |
| `feishu.download_images` | boolean，可选 | 是否下载 Feishu 文档中的图片 |
| `feishu.request_timeout` | number，`> 0`，可选 | Feishu 请求超时秒数 |

`feishu.domain` 不在 Account API；它始终由 Cluster 管理。Account 未设置整个 `feishu`
section 时使用完整 Cluster Feishu 配置；一旦设置，以上 Account 字段使用显式值或 Feishu
默认值，只有 `domain` 仍来自 Cluster。`github` 和 `acl` 不回退到 Cluster。

**读取 Account 配置**

```bash
curl http://localhost:1933/api/v1/admin/accounts/acme/configuration \
  -H "X-API-Key: <root-key>"
```

```json
{
  "status": "ok",
  "result": {
    "account_id": "acme",
    "settings": {
      "embedding": {
        "max_retries": 5
      },
      "agent_evolution": {
        "enabled": false
      }
    }
  }
}
```

除 Agent Evolution 开关外，响应不会展开 Cluster 值、默认值或最终生效的 Embedding/VectorDB 组合。例如上例没有
Account 模型 binding 时，实际调用仍会使用 Cluster 模型 binding。

**修改动态 Account 配置**

以下示例假定 Account 已在创建时声明了包含 `model` 与 `dimension` 的 `dense`
binding；PATCH 只轮换其 credentials 并更新动态运行参数。

```bash
curl -X PATCH http://localhost:1933/api/v1/admin/accounts/acme/configuration \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-key>" \
  -d '{
    "settings": {
      "embedding": {
        "max_retries": 5,
        "dense": {
          "credentials": [{
            "id": "primary",
            "provider": "openai",
            "model": "embed-deployment-v2",
            "api_key": "<new-api-key>",
            "api_base": "https://embedding.example/v1"
          }]
        }
      }
    }
  }'
```

```json
{
  "status": "ok",
  "result": {
    "account_id": "acme",
    "settings": {
      "embedding": {
        "max_retries": 5,
        "dense": {
          "model": "text-embedding-3-large",
          "dimension": 3072,
          "credentials": [{
            "id": "primary",
            "provider": "openai",
            "model": "embed-deployment-v2",
            "api_key": "<new-api-key>",
            "api_base": "https://embedding.example/v1"
          }]
        }
      }
    }
  }
}
```

对象递归合并，数组整体替换。因此上例会替换 `dense.credentials` 的全部 failover
链，而不是按 `id` 合并。动态叶子设为 `null` 会删除该 Account 值，例如
`{"settings":{"embedding":{"max_retries":null}}}`；之后由向量解析器采用 Cluster
对应值。空对象不会清空已有对象。

**Account VLM 与 Query Planner 字段**

`vlm` 和 `query_planner` 使用相同 schema，均为动态段：

| 路径 | 类型和约束 | 含义 |
| --- | --- | --- |
| `*.model` | 非空 string，必填 | 默认模型名 |
| `*.credentials` | 非空 array，必填，整体替换 | 按数组顺序使用的 provider/failover binding |
| `*.timeout` | number，`> 0`，可选 | Account 请求超时秒数；删除后使用 Cluster timeout |
| `*.credentials[].id` | string，可选 | credential 标识 |
| `*.credentials[].provider` | string，必填 | `volcengine`、`openai`、`azure`、`kimi`、`glm`、`litellm` 或 `openai-codex` |
| `*.credentials[].model` | string，可选 | 覆盖外层 `model`，可用于 endpoint/deployment ID |
| `*.credentials[].api_key` | string，可选 | provider API Key；除 `litellm` 外通常必需，`openai-codex` 可使用本机 Codex OAuth |
| `*.credentials[].api_base` | string，可选 | API endpoint |
| `*.credentials[].api_version` | string，可选 | Azure 等 API 的版本 |
| `*.credentials[].forward_api_key` | boolean，可选 | 是否把 API Key 透传给 LiteLLM |
| `*.credentials[].extra_headers` | `map<string, string>`，可选 | 请求附加 HTTP headers；map key 为 header 名，value 为 header 值 |
| `*.credentials[].extra_request_body` | `map<string, JSON value>`，可选 | 原样追加到 OpenAI-compatible completion 请求 body 的 provider 扩展字段；顶层 `stream` 不允许 |
| `*.credentials[].reasoning_effort` | string，可选 | OpenAI-compatible reasoning 强度 |
| `*.credentials[].keepalive_expiry` | number，`>= 0`，可选 | HTTP 空闲连接存活秒数 |
| `*.credentials[].max_tokens` | integer，`> 0`，可选 | 覆盖外层输出 token 上限 |

Account 未配置 `vlm` 时使用 Cluster VLM。配置 Account `vlm` 后，模型、provider、
endpoint 与凭据只取 Account 值；Cluster 仅提供未归属 Account 的通用运行行为。
Query Planner 优先级为 Account `query_planner`、Account `vlm`、Cluster
`query_planner`、Cluster `vlm`。

`extra_headers` 与 `extra_request_body` 的 key 不由 OpenViking 枚举，必须遵循目标
provider 的 API 契约。它们仅属于该 credential，不会与 Cluster 同名 object 或其他
credential 合并；不能用 `extra_request_body` 设置 `stream`，因为 OpenViking VLM 接口
只返回完整响应。

**Account Embedding 字段**

未设置的字段不写入 Account；向量解析器在运行时按需使用 Cluster 的相应值。若 Account
创建时声明 `dense`、`sparse` 或 `hybrid`，该 mode 必须是完整的 Account binding。
`hybrid` 不能与 `dense` 或 `sparse` 同时出现。

| 路径 | 生命周期 | 类型和约束 | 含义 |
| --- | --- | --- | --- |
| `embedding.dense` / `sparse` / `hybrid` | mode 存在性创建期 | object/null | 三种模型输出模式；创建后不能新增、删除或切换 |
| `embedding.max_concurrent` | 动态 | integer，`>= 1` | 该 Account 的入库文档 Embedding 调用并发上限；检索查询的 Embedding 请求不受此限制 |
| `embedding.max_retries` | 动态 | integer，`>= 0` | 瞬时 provider 错误重试次数 |
| `embedding.circuit_breaker.failure_threshold` | 动态 | integer，`>= 1` | 熔断前的连续失败次数 |
| `embedding.circuit_breaker.reset_timeout` | 动态 | number，`> 0` | 熔断恢复基础等待秒数 |
| `embedding.circuit_breaker.max_reset_timeout` | 动态 | number，`> 0` | 熔断恢复等待上限秒数 |
| `embedding.text_source` | 创建期 | `content_only` / `summary_first` | 写入向量使用的文本来源 |
| `embedding.max_input_tokens` | 创建期 | integer，`>= 100` | 单次向量化的输入 token 上限 |
| `embedding.*.model` | 创建期 | 非空 string，mode 首次声明时必填 | 模型身份 |
| `embedding.*.dimension` | 创建期 | integer，`> 0`，mode 首次声明时必填 | 向量维度；必须与有效 VectorDB 一致 |
| `embedding.*.input` | 创建期 | `text` / `multimodal`，可选 | 输入模式 |
| `embedding.*.query_param` / `document_param` | 创建期 | string，可选 | 非对称检索的 query/document 参数 |
| `embedding.*.version` | 创建期 | string，可选 | 模型版本 |
| `embedding.*.credentials` | 动态 | 非空 array，整体替换 | Account provider/failover binding |
| `embedding.*.failback_timeout_seconds` | 动态 | number，`> 0` | 回切主 credential 前的等待秒数 |
| `embedding.*.failback_request_count` | 动态 | integer，`>= 1` | 使用备用 credential 后尝试回切的请求数 |

`embedding.*.credentials` 是有序数组，数组首项优先；失败时按数组顺序尝试后续
credential。每个元素的 schema 如下：

| 字段 | 类型和约束 | 含义 |
| --- | --- | --- |
| `id` | string，可选 | credential 稳定标识；未设置时运行时生成按数组下标命名的标识 |
| `provider` | string，必填 | 小写 provider 名：`openai`、`azure`、`volcengine`、`vikingdb`、`jina`、`ollama`、`gemini`、`voyage`、`dashscope`、`minimax`、`cohere`、`litellm` 或 `local` |
| `model` | 非空 string，可选 | 覆盖该 mode 的外层 `model`；未设置时使用外层 `model`，常用于 endpoint/deployment ID |
| `api_key` | string，可选 | API Key。具体 provider 是否必填见下表 |
| `api_base` | string，可选 | OpenAI-compatible 或 Azure endpoint |
| `api_version` | string，可选 | Azure 等 API 的版本参数 |
| `ak` | string，可选 | VikingDB Embedding provider 的 Access Key |
| `sk` | string，可选 | VikingDB Embedding provider 的 Secret Key |
| `region` | string，可选 | VikingDB Embedding provider 的区域 |
| `host` | string，可选 | provider endpoint 或路由 host |
| `extra_headers` | `map<string, string>`，可选 | 发往 provider 的附加 HTTP headers |

每个 credential 都必须独立完成 provider 所需的连接与鉴权，不能从 Cluster 或同一数组
的其他 credential 借用字段：

| provider | 必填或可替代字段 | 说明 |
| --- | --- | --- |
| `openai` | `api_key` 或 `api_base` | `api_base` 可用于不要求 API Key 的本地 OpenAI-compatible 服务 |
| `azure` | `api_key` 和 `api_base` | `api_version` 可按 Azure endpoint 要求补充 |
| `volcengine`、`jina`、`gemini`、`voyage`、`dashscope`、`minimax`、`cohere` | `api_key` | 其他连接字段按对应 provider 的调用方式选填 |
| `vikingdb` | `ak`、`sk` 和 `region` | 三项必须同时提供 |
| `ollama`、`litellm`、`local` | 无强制鉴权字段 | 仍必须有外层或 credential `model`；实际 endpoint、环境变量或本地模型要求由对应 provider 处理 |

credential 的 `model` 可以省略并使用该 mode 的外层 `model`。凭据数组一旦提供，不会
拼接 Cluster 的 provider、endpoint、鉴权或 provider-specific 字段。`batch_size`、
`encoding_format`、`extra_body`、`model_path`、`cache_dir`、融合/视频参数、
`allow_metadata_override` 及 credentials 外层 provider/auth 字段均不在 Account API
范围内。

存量 Account 可以更新动态运行参数；但不能借 PATCH 首次创建 model mode，因为 `model`、
`dimension` 和 mode 组合都是创建期契约。`embedding: {}` 合法，表示没有 Account
Embedding 覆盖；作为 PATCH 提交时只会合并，不会清空已有设置。

**Account VectorDB 字段**

`vectordb` 只能作为 Account 创建请求的 `settings.vectordb` 提交，所有字段均为创建期。
未提交时该 Account 使用 Cluster VectorDB；已提交时 Account 连接与鉴权完整替换 Cluster
连接与鉴权，即使 backend 类型相同也不会合并。

| 路径 | 类型和约束 | 含义 |
| --- | --- | --- |
| `vectordb.backend` | 必填：`http`、`volcengine`、`vikingdb` | Account 仅支持远端 backend |
| `vectordb.name` | 非空 string，必填 | collection 名 |
| `vectordb.url` | string；`http` 时必填 | HTTP backend endpoint |
| `vectordb.project` | 非空 string，默认 `default` | project 名；`project_name` 为内部字段名 |
| `vectordb.index_name` | 非空 string，必填 | index 名 |
| `vectordb.distance_metric` | `cosine`、`l2`、`ip`，默认 `cosine` | 距离度量 |
| `vectordb.dimension` | integer，`> 0`，必填 | 必须与有效 Embedding dimension 一致 |
| `vectordb.sparse_weight` | number，`>= 0`，默认 `0` | sparse/hybrid 检索权重 |

VectorDB 子对象也全部为创建期字段：

| 路径 | 类型和约束 | 含义 |
| --- | --- | --- |
| `vectordb.volcengine.ak` | string，可选 | AK/SK 鉴权模式的 Access Key；该模式必填 |
| `vectordb.volcengine.sk` | string，可选 | AK/SK 鉴权模式的 Secret Key；该模式必填 |
| `vectordb.volcengine.api_key` | string，可选 | Data API Key 鉴权模式；设置后不再要求 AK/SK |
| `vectordb.volcengine.session_token` | string，可选 | AK/SK 模式可选的 STS 临时凭据 token |
| `vectordb.volcengine.region` | string，可选 | AK/SK 模式必填；API Key 模式与 `host` 至少提供一个 |
| `vectordb.volcengine.host` | string，可选 | API Key 模式的数据面 endpoint；API Key 模式与 `region` 至少提供一个 |
| `vectordb.vikingdb.host` | 非空 string；`vikingdb` 时必填 | 私有部署 VikingDB endpoint |
| `vectordb.vikingdb.headers` | `map<string, string>`，可选 | 私有部署请求 headers；map key 为 header 名，value 为 header 值 |

不支持 Account `local`、`cuvs`、`path`、cuVS 调优或 `custom_params`。远端 collection、
index、schema 和授权由外部控制面预先创建；接口只做本地配置与 Embedding/VectorDB 联合
校验，不探测远端资源。配置有效后，查询、导入、队列写入、Reindex 和 OVPack 都按目标
Account 路由，ROOT 代表某个 Account 执行业务时也遵守这一规则。

每次 Embedding 创建或更新都会校验有效 Embedding/VectorDB pair，包括向量维度、输出
模式、稀疏权重、distance metric、provider 配置与鉴权完整性。校验失败不会发布新配置；
运行时连接、鉴权、collection/index 不存在或 schema 漂移只会使当前 Account 操作失败，
不会回退到其他 Account 或 Cluster VectorDB。凭据或 endpoint 动态更新仅影响后续调用，
在途调用会完成；系统不会自动迁移或重建历史向量，调用方必须保证模型语义兼容。

#### user_settings

ROOT 可读写任意 User 的配置，ADMIN 可读写所属 account 内非 GLOBAL User 的配置，
USER 仅可读写自己的配置：URL 中的 `account_id` 和 `user_id` 必须同时匹配认证身份。
User 配置接口支持 `add_targets`、`memory_policy`、`ttl` 和 `privacy`。顶层统一的 `memory_types` 控制允许抽取的记忆类型。
用户记忆根据每条 Message 的 `peer_id` 自动写入 Self 或 Peer；Agent 记忆始终只写入
Self。

```http
GET /api/v1/admin/accounts/{account_id}/users/{user_id}/settings
PATCH /api/v1/admin/accounts/{account_id}/users/{user_id}/settings
Content-Type: application/json

{
  "memory_policy": {
    "memory_types": ["profile", "preferences", "events", "entities", "experiences"]
  }
}
```

响应直接返回 User 级 `memory_policy`，并展开默认记忆类型和 Agent 记忆依赖；配置
`experiences` 时会展开为 `cases`、`trajectories`、`experiences`；
该结果不受 account 级 Agent 进化开关影响，Account 开关通过 Account configuration 管理。
更新前会备份到该 User 的 `settings/user_config.backup.json`。未显式配置策略的
Session 在 commit 时读取该 User 最新策略；User 未覆盖时，依次回退到
`server.user_config_defaults.memory_policy` 和内核默认策略。若要清除已持久化的
User override 并重新继承上述默认值，请 PATCH `{"memory_policy": null}`。
`{"memory_policy": {}}` 表示显式策略，不会清除 override。

`add_targets` 在 GET/PATCH 响应中返回当前 User 生效的添加位置：User 未设置某个
字段时使用 `server.user_config_defaults.add_targets`，`viking://~` 按被管理的 User
展开。两处都未设置时，该字段为 `null`，由添加操作采用自身的默认目标规则。
`add_resource` 的显式 `to` / `parent`、`add_skill` 的显式 `target_uri` 仍然优先。

```http
PATCH /api/v1/admin/accounts/acme/users/alice/settings
Content-Type: application/json

{"add_targets": {"resource_uri": "viking://~/resources/project-a", "skill_uri": "viking://~/skills"}}
```

`add_targets` 支持逐字段更新：省略字段表示保留，字段设为 `null` 恢复该项默认值，
整个 `add_targets` 设为 `null` 清除用户的添加位置设置。返回的默认值不会写回存储。
新调用通过此接口维护添加位置，USER 使用自身的 `account_id` 和 `user_id`。
以下旧接口本版本继续保留普通用户管理自身添加位置的能力，已标记 deprecated，计划下个版本移除：

```http
GET /api/v1/user-settings/add-locations
PATCH /api/v1/user-settings/add-locations
DELETE /api/v1/user-settings/add-locations
```

`ttl` 仍返回用户显式设置的值，不在此接口补全其他层级的 TTL。

`privacy` 在 GET/PATCH 响应中返回生效配置：

| 字段 | 说明 | 内置默认值 |
|---|---|---|
| `privacy.mode` | `off`、`registered`、`auto` 或 `auto_strict`，详见[隐私配置](../../concepts/security-and-privacy.md) | `off` |
| `privacy.restore` | 是否在 `raw=true` 读取 Skill、Session 时还原占位符 | `true` |
| `privacy.custom_rules` | 自定义规则数组；每项提供唯一的 `id`，以及 `prefix` + `min_length` 或 `regex` | `[]` |
| `privacy.never_mask` | 不参与自动发现和按值匹配的精确字符串值 | `[]` |

例如 PATCH `{"privacy":{"mode":"auto"}}` 开启 Skill、Session 的自动发现与保护。规则中的 `min_length` 是前缀后至少需要的字符数，`regex` 使用 Rust 正则语法。省略字段表示保留，`null` 恢复继承，数组整体替换（`[]` 表示清空）；`{"privacy":null}` 清除所有用户隐私设置。

---

#### create_account

##### 1. 用途与说明

创建新工作区及其首个管理员用户。

**处理流程：**
1. 验证请求者具有 ROOT 权限
2. 使用 API Key Manager 创建账户和初始管理员用户
3. 初始化账户级目录结构
4. 初始化管理员用户的个人目录
5. 写入可选的初始管理员用户配置
6. 返回账户信息和用户密钥（非 trusted 模式下）

##### 2. 接口和参数说明

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| account_id | str | 是 | - | 工作区 ID；新建文件存储账户不超过 255 个 UTF-8 字节 |
| admin_user_id | str | 是 | - | 首个管理员用户 ID |
| seed | str | 否 | `null` | 可选的确定性 API Key seed。传入后，key secret 为 `sha256(user_id + "\0" + seed)` |
| user_config | object | 否 | `null` | 首个管理员用户的初始配置。支持 `add_targets.resource_uri`、`add_targets.skill_uri`、`memory_policy` 和 `privacy` |
| settings | object | 否 | `null` | Account 运行时初始配置。仅 ROOT 可提交；支持 `feishu`、`github`、`acl`、`agent_evolution`、`vlm`、`query_planner`、`embedding` 和 `vectordb`。其中 `vectordb` 及 Embedding 创建期字段只能在这里设置 |

**说明：**
- 文件存储账户创建时，超过 255 个 UTF-8 字节的 `account_id` 会在写入账户注册表前返回 `INVALID_ARGUMENT`。新持久化的 user ID 在所有账户存储 Provider 中最多 255 个字符。trusted 模式会在加入自动注册队列前拒绝超长的新 user ID 和新建的超长账户，避免无效身份阻塞其他身份注册；已有的超长 File user 和 account 仍可读取。
- 在 `trusted` 模式下，只创建身份和角色，不生成个人密钥、密钥哈希或密钥索引；响应不包含 `user_key`，`seed` 不参与处理。
- 省略 `seed` 时随机生成 API Key。运行确定性示例前，将 `OV_KEY_SEED` 设为安全生成的秘密值；Go 示例还需导入 `os`。不要使用短字符串或可预测内容作为 seed。
- 创建要求 Account 配置或 Cluster 回退后有效的 VLM、Embedding、VectorDB。校验不发送模型请求或申请远端资源，失败不会留下 Account、用户或配置文件。
- Account `vlm`、`query_planner`、`embedding` 和 `vectordb` 是 ROOT-only 配置；字段 schema、生命周期和校验见上文 [Account Configuration 接口参考](#account-configuration-接口参考)。当前 Python SDK、CLI 及其他 SDK 的创建账号封装尚未暴露 `settings` 参数，使用此能力请直接调用 HTTP API。
- 不再支持 account 级 namespace 隔离配置。用户记忆使用 user-scoped namespace，一对多外部参与者通过 `peer_id` 表达。
- `user_config.add_targets.resource_uri` 必须是资源目录 URI：`viking://resources` 或 `viking://resources/...`、`viking://~/resources` 或 `viking://~/resources/...`、`viking://~/peers/{peer_id}/resources` 或 `viking://~/peers/{peer_id}/resources/...`。
- `user_config.add_targets.skill_uri` 只能是 `viking://~/skills` 或 `viking://agent/skills`。

##### 3. 使用示例

**HTTP API**

```
POST /api/v1/admin/accounts
```

```bash
curl -X POST http://localhost:1933/api/v1/admin/accounts \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-key>" \
  -d '{
    "account_id": "acme",
    "admin_user_id": "alice"
  }'
```

创建独立 Embedding 与 VectorDB 的 Account：

```bash
curl -X POST http://localhost:1933/api/v1/admin/accounts \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-key>" \
  -d '{
    "account_id": "acme-isolated",
    "admin_user_id": "alice",
    "settings": {
      "embedding": {
        "dense": {
          "model": "text-embedding-3-large",
          "dimension": 3072,
          "credentials": [{
            "provider": "openai",
            "api_key": "<embedding-api-key>"
          }]
        }
      },
      "vectordb": {
        "backend": "vikingdb",
        "name": "acme_context",
        "index_name": "default",
        "dimension": 3072,
        "vikingdb": {
          "host": "https://vikingdb.example"
        }
      }
    }
  }'
```

**trusted 模式**

配置 `server.root_api_key` 后，直接用 root key 调用 Admin API；无需先注册网关用户，也无需切换到 `api_key` 模式。这类请求可以省略身份头，避免与 URL 中的目标 account/user 不匹配。

```bash
curl -X POST http://localhost:1933/api/v1/admin/accounts \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-key>" \
  -d '{
    "account_id": "acme",
    "admin_user_id": "alice"
  }'
```

**Python SDK**

```python
import openviking_sdk as ov

client = ov.SyncHTTPClient(api_key="<root-key>")
client.initialize()

result = client.admin_create_account(
    account_id="acme",
    admin_user_id="alice",
)
print(f"Account created: {result['account_id']}")
print(f"Admin user: {result['admin_user_id']}")
print(f"User key: {result.get('user_key', '(not exposed in trusted mode)')}")

result = client.admin_create_account(
    account_id="acme-private",
    admin_user_id="alice",
    user_config={
        "add_targets": {
            "resource_uri": "viking://~/resources",
            "skill_uri": "viking://~/skills",
        }
    },
)
```

**TypeScript SDK**

```typescript
console.log(await client.adminCreateAccount("account-id", "admin-user-id"));
```

**Go SDK**

```go
result, err := client.AdminCreateAccount(ctx, "acme", "alice")
if err != nil {
    return err
}
fmt.Println(result["account_id"])

seed := os.Getenv("OV_KEY_SEED")
result, err = client.AdminCreateAccountWithOptions(ctx, "acme-private", "alice", &openviking.AdminCreateAccountOptions{
    Seed: &seed,
    UserConfig: map[string]any{
        "add_targets": map[string]any{
            "resource_uri": "viking://~/resources",
            "skill_uri":    "viking://~/skills",
        },
    },
})
```

**响应示例**

```json
{
  "status": "ok",
  "result": {
    "account_id": "acme",
    "admin_user_id": "alice",
    "user_key": "7f3a9c1e..."
  }
}
```

---

#### list_accounts

##### 1. 用途与说明

列出所有工作区（仅 ROOT）。

**处理流程：**
1. 验证请求者具有 ROOT 权限
2. 调用 API Key Manager 获取所有账户列表（按创建顺序排列）
3. 应用可选的 `name` 过滤
4. 应用可选的 `limit`/`page` 分页
5. 返回包含账户 ID、创建时间和用户数量的列表

##### 2. 接口和参数说明

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| name | str | 否 | null | 按账户 ID 过滤（通配符 `*` 和 `?` 匹配） |
| limit | int | 否 | null | 每页数量（≥1）。省略则返回所有匹配项 |
| page | int | 否 | 1 | 从 1 开始的页码；仅在设置了 `limit` 时生效 |
| query | str | 否 | null | 对账户 ID 做不区分大小写的子串匹配 |

结果按创建顺序返回。

##### 3. 使用示例

**HTTP API**

```
GET /api/v1/admin/accounts
```

```bash
# 列出所有账户
curl -X GET http://localhost:1933/api/v1/admin/accounts \
  -H "X-API-Key: <root-key>"

# 带过滤条件（通配符 name 匹配）
curl -X GET "http://localhost:1933/api/v1/admin/accounts?name=*acme*" \
  -H "X-API-Key: <root-key>"

# 不区分大小写的子串搜索
curl -X GET "http://localhost:1933/api/v1/admin/accounts?query=acme" \
  -H "X-API-Key: <root-key>"

# 分页（每页 50，取第 2 页）
curl -X GET "http://localhost:1933/api/v1/admin/accounts?limit=50&page=2" \
  -H "X-API-Key: <root-key>"
```

**Python SDK**

```python
import openviking_sdk as ov

client = ov.SyncHTTPClient(api_key="<root-key>")
client.initialize()

accounts = client.admin_list_accounts(name="*acme*", limit=50, page=1)
for account in accounts:
    print(f"Account: {account['account_id']}, created: {account['created_at']}, users: {account['user_count']}")
```

**TypeScript SDK**

```typescript
console.log(await client.adminListAccounts({ name: "*acme*", limit: 50, page: 1 }));
```

**Go SDK**

```go
accounts, err := client.AdminListAccounts(ctx)
if err != nil {
    return err
}
fmt.Println(accounts)
```

**响应示例**

```json
{
  "status": "ok",
  "result": [
    {"account_id": "default", "created_at": "2026-02-12T10:00:00Z", "user_count": 1},
    {"account_id": "acme", "created_at": "2026-02-13T08:00:00Z", "user_count": 2}
  ]
}
```

---

#### delete_account

##### 1. 用途与说明

异步删除工作区及其所有关联用户和数据（仅 ROOT）。接口返回 HTTP `202` 和 `task_id`，不等待数据清理完成。

**处理流程：**
1. 验证 ROOT 权限，持久化账号删除标记，立即拒绝账号密钥和普通请求；创建系统作用域的 `account_delete` Task 并持久化入队，返回 `status=deleting` 和 `task_id`
2. 后台停止该账号的 Watch 和业务任务，清理向量、OAuth 授权、用量审计数据和整个账号 AGFS 目录（包含账号内的任务记录）
3. 清理成功后移除账号注册记录，将 Task 标记为 `completed`

账号和用户清理共用一个串行消费的数据清理队列。账号任务直接清理整个账号。后续用户清理任务发现目标已删除时，完成并跳过；旧任务也不会清理重建的同名账号或用户。归属该账号的任务记录一并删除，后续消息不会重建这些记录；系统作用域的清理 Task 仍可查询。

##### 2. 接口和参数说明

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| account_id | str | 是 | - | 要删除的工作区 ID |

**说明：**
- 删除操作是不可逆的，会级联删除该账户下的所有数据
- 清理失败时，Task 标记为 `failed` 并记录错误原因；账号保持 `deleting`
- 正在删除时重复请求返回同一个 Task；失败后再次请求会创建重试 Task，处理剩余数据
- 服务重启后恢复未完成任务；删除期间不能重建同名账号，也不能恢复账号使用
- 向量先按账号条件分页枚举 ID，再分批提交删除，每次删除请求最多 100 条，不受原来的单次 10 万条总量上限限制
- 向量删除以删除接口成功为准，不要求即时 Count 归零或回读为空；即使 Task 已完成，远程索引仍可能因同步延迟短暂返回旧数据
- 账号列表中的 `status` 为 `active` 或 `deleting`；删除中的账号同时返回 `task_id`
- 使用 ROOT 调用 `GET /api/v1/tasks/{task_id}` 查看状态和错误；清理任务只使用 `pending`、`running`、`completed`、`failed` 状态，不细分清理阶段，只有 `completed` 表示清理完成

##### 3. 使用示例

**HTTP API**

```
DELETE /api/v1/admin/accounts/{account_id}
```

```bash
curl -X DELETE http://localhost:1933/api/v1/admin/accounts/acme \
  -H "X-API-Key: <root-key>"
```

**Python SDK**

```python
import openviking_sdk as ov

client = ov.SyncHTTPClient(api_key="<root-key>")
client.initialize()

result = client.admin_delete_account(account_id="acme")
print(f"Cleanup task: {result['task_id']}")
```

**TypeScript SDK**

```typescript
await client.adminDeleteAccount("account-id");
```

**Go SDK**

```go
result, err := client.AdminDeleteAccount(ctx, "acme")
if err != nil {
    return err
}
fmt.Println(result["task_id"])
```

**响应示例**

```json
{
  "status": "ok",
  "result": {
    "account_id": "acme",
    "status": "deleting",
    "task_id": "550e8400-e29b-41d4-a716-446655440000"
  }
}
```

---

#### register_user

##### 1. 用途与说明

在工作区中注册新用户。

**处理流程：**
1. 验证请求者具有 ROOT 权限，或为本账户的 ADMIN
2. 调用 API Key Manager 注册新用户
3. 初始化新用户的个人目录
4. 写入可选的初始用户配置
5. 返回用户信息和用户密钥（非 trusted 模式下）

##### 2. 接口和参数说明

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| account_id | str | 是 | - | 工作区 ID |
| user_id | str | 是 | - | 用户 ID |
| role | str | 否 | "user" | 要分配的角色。`ROOT` 和同 account 的 `ADMIN` 可直接注册 `"user"` 或 `"admin"`；只有 `ROOT` 可以注册 `"global"`。ROOT 身份只来自 `server.root_api_key`。 |
| seed | str | 否 | `null` | 可选的确定性 API Key seed。传入后，key secret 为 `sha256(user_id + "\0" + seed)` |
| user_config | object | 否 | `null` | 新用户的初始配置。支持 `add_targets.resource_uri`、`add_targets.skill_uri`、`memory_policy` 和 `privacy` |

**说明：**
- 在 `trusted` 模式下，只创建身份和角色，不生成个人密钥、密钥哈希或密钥索引；响应不包含 `user_key`，`seed` 不参与处理。
- 省略 `seed` 时随机生成 API Key。运行确定性示例前，将 `OV_KEY_SEED` 设为安全生成的秘密值；Go 示例还需导入 `os`。不要使用短字符串或可预测内容作为 seed。
- ADMIN 只能在自己所属的 account 中注册用户
- `"global"` 仅用于创建。只有 ROOT 可以创建、销毁、轮换或修改 GLOBAL 身份的用户组；任何身份（包括 ROOT）都不能将现有角色与 GLOBAL 相互转换，需要销毁后重建。ADMIN 和 USER 可以在用户列表中感知 GLOBAL 身份的存在，但不会获得其凭据或管理入口。
- 无法通过用户注册接口直接创建 `"root"` 角色
- `user_config.add_targets.resource_uri` 必须是资源目录 URI：`viking://resources` 或 `viking://resources/...`、`viking://~/resources` 或 `viking://~/resources/...`、`viking://~/peers/{peer_id}/resources` 或 `viking://~/peers/{peer_id}/resources/...`。
- `user_config.add_targets.skill_uri` 只能是 `viking://~/skills` 或 `viking://agent/skills`。

##### 3. 使用示例

**HTTP API**

```
POST /api/v1/admin/accounts/{account_id}/users
```

```bash
curl -X POST http://localhost:1933/api/v1/admin/accounts/acme/users \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-or-admin-key>" \
  -d '{
    "user_id": "bob",
    "role": "user"
  }'
```

**Python SDK**

```python
import openviking_sdk as ov

client = ov.SyncHTTPClient(api_key="<root-or-admin-key>")
client.initialize()

result = client.admin_register_user(
    account_id="acme",
    user_id="bob",
    role="user",
)
print(f"User registered: {result['user_id']}")
print(f"User key: {result.get('user_key', '(not exposed in trusted mode)')}")

result = client.admin_register_user(
    account_id="acme",
    user_id="bob-private",
    role="user",
    user_config={"add_targets": {"resource_uri": "viking://~/resources/project-a"}},
)
```

**TypeScript SDK**

```typescript
console.log(await client.adminRegisterUser("account-id", "user-id", "user"));
```

**Go SDK**

```go
result, err := client.AdminRegisterUser(ctx, "acme", "bob", "user")
if err != nil {
    return err
}
fmt.Println(result["user_id"])

seed := os.Getenv("OV_KEY_SEED")
result, err = client.AdminRegisterUserWithOptions(ctx, "acme", "bob-private", "user", &openviking.AdminRegisterUserOptions{
    Seed: &seed,
    UserConfig: map[string]any{
        "add_targets": map[string]any{"resource_uri": "viking://~/resources/project-a"},
    },
})
```

**响应示例**

```json
{
  "status": "ok",
  "result": {
    "account_id": "acme",
    "user_id": "bob",
    "user_key": "d91f5b2a..."
  }
}
```

---

#### list_users

##### 1. 用途与说明

列出工作区中的活跃用户。正在删除中的用户不会返回。

**处理流程：**
1. 验证请求者具有 ROOT 权限，或为本账户的 ADMIN/USER
2. 调用 API Key Manager 获取活跃用户列表（按创建顺序排列）
3. 应用可选的过滤条件（name、role）
4. 应用可选的 `limit`/`page` 分页
5. 按调用者角色返回密钥信息（trusted 模式下不包含密钥信息）

##### 2. 接口和参数说明

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| account_id | str | 是 | - | 工作区 ID |
| name | str | 否 | null | 按用户 ID 过滤（通配符 `*` 和 `?` 匹配） |
| role | str | 否 | null | 按角色过滤 |
| query | str | 否 | null | 仅 HTTP，按用户 ID 做不区分大小写的字面包含匹配 |
| include_summary | bool | 否 | false | 仅 HTTP，以对象返回分页用户和账号统计 |
| include_credentials | bool | 否 | true | 仅 HTTP。ROOT 获取所有可用明文密钥；ADMIN 获取自身明文及他人的打码前缀；USER 仅获取自身密钥。设为 false 时返回 `user_id`、`role` 和 `api_key_available`，不返回密钥或前缀；USER 仅自身行包含可用状态。仅当服务端能读取完整 key 并用于服务端绑定时可用状态才为 true，仅存哈希的凭据返回 false。 |
| limit | int | 否 | null | 每页数量（≥1）。省略则返回所有匹配项 |
| page | int | 否 | 1 | 从 1 开始的页码；仅在设置了 `limit` 时生效 |

**说明：**
- 结果按创建顺序返回
- ADMIN 和 USER 只能列出自己所属 account 中的用户。
- ROOT 可通过 `api_key` 获取全部已存储的明文密钥。ADMIN 获取自身明文及他人的打码 `key_prefix`；GLOBAL 身份的凭据只由 ROOT 可见，ADMIN 只能看到 `api_key_available`，不返回 `api_key` 或 `key_prefix`。使用个人 API Key 认证的 USER 仅获取自身已存储密钥，其他行不包含 `api_key` 或 `key_prefix`。OAuth 等其他认证方式不授予 USER 查看已存储凭据的权限。自身匹配是严格匹配：列表 account、行内 user ID 以及三段式 key 内嵌的 account/user 段必须全部等于调用方认证身份；不匹配的 key 对 ADMIN 打码，对 USER 隐藏。
- ADMIN 打码保留密钥前两段和 secret 的最后 4 个字符，secret 中其余每个字符均替换为 `*`；secret 不超过 4 个字符或密钥格式无效时完全隐藏。仅存哈希的凭据无法恢复明文，其已有前缀仅 ROOT/ADMIN 及凭据所属 USER 可见。
- 打码在服务端执行，同时覆盖 HTTP 和 MCP 的 `list_users(include_credentials=true)`，因此 CLI/SDK 的 JSON 输出也受保护。客户端只能将 `key_prefix` 用于展示，切换身份时需要另行提供可用密钥。
- `ov admin list-users` 默认还会在 CLI 侧对明文 `api_key` 行使用相同格式打码，table 和 JSON 输出保持一致，并在 stderr 打印提示。传入 `--reveal-api-keys` 可输出明文：ROOT 会显示全部密钥，ADMIN/USER 仍只能看到自身密钥；其他行对 ADMIN 打码，对 USER 完全隐藏密钥和前缀。该 flag 只影响 CLI 渲染，不改变服务端响应。table 输出会把服务端的 `api_key`（明文或 CLI 打码值）与 `key_prefix` 合并为同一个 `api_key` 列；JSON 输出保留服务端的字段名。
- 创建用户与重置密钥仍会向 ROOT 或 ADMIN 返回新密钥；USER 使用个人 API Key 认证时可以重新生成自身密钥。
- 在 `trusted` 模式下，响应中不会包含 `api_key` 或 `key_prefix` 字段
- 用户删除开始后，不再出现在该列表中

**带统计的响应（HTTP）：** 设置 `include_summary=true` 后，`result` 返回对象：`users` 为当前页，`total` 为匹配人数，`account_total` 为账号总人数，`manager_count` 为 admin/root 人数，`key_count` 为具有可见密钥或前缀的用户数。USER 响应不包含 `key_count`。账号统计不受搜索和角色过滤影响，并排除正在删除的用户；禁用密钥展示时 `key_count` 为零。默认仍返回用户数组，兼容现有调用。

`query` 对用户 ID 做去除首尾空格、不区分大小写的字面包含匹配，可与已有的 `name` 通配符、`role` 过滤组合。例如：

```text
GET /api/v1/admin/accounts/acme/users?limit=20&page=1&query=alice&include_summary=true
```

##### 3. 使用示例

**HTTP API**

```
GET /api/v1/admin/accounts/{account_id}/users
```

```bash
# 列出所有用户
curl -X GET http://localhost:1933/api/v1/admin/accounts/acme/users \
  -H "X-API-Key: <root-or-admin-key>"

# 带过滤条件（通配符 name 匹配）
curl -X GET "http://localhost:1933/api/v1/admin/accounts/acme/users?name=*ali*&role=admin" \
  -H "X-API-Key: <root-or-admin-key>"

# 分页（每页 50，取第 2 页）
curl -X GET "http://localhost:1933/api/v1/admin/accounts/acme/users?limit=50&page=2" \
  -H "X-API-Key: <root-or-admin-key>"
```

**Python SDK**

```python
import openviking_sdk as ov

client = ov.SyncHTTPClient(api_key="<root-or-admin-key>")
client.initialize()

users = client.admin_list_users(account_id="acme", name="*ali*", limit=50, page=1)
for user in users:
    print(f"User: {user['user_id']}, role: {user['role']}")
```

**TypeScript SDK**

```typescript
console.log(await client.adminListUsers("account-id", { name: "*ali*", limit: 50, page: 1 }));
```

**Go SDK**

```go
users, err := client.AdminListUsers(ctx, "acme")
if err != nil {
    return err
}
fmt.Println(users)
```

**响应示例**

```json
{
  "status": "ok",
  "result": [
    {"user_id": "alice", "role": "admin"},
    {"user_id": "bob", "role": "user"}
  ]
}
```

---

#### remove_user

##### 1. 用途与说明

从工作区中移除用户。用户 API Key 会立即失效，其拥有的数据清理异步执行。

**处理流程：**
1. 验证请求者具有 ROOT 权限，或为本账户的 ADMIN
2. 写入删除 fence，并使用户 API Key 失效
3. 提交一个持久化清理任务，删除该用户拥有的数据
4. 返回删除任务 ID

##### 2. 接口和参数说明

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| account_id | str | 是 | - | 工作区 ID |
| user_id | str | 是 | - | 要移除的用户 ID |

**说明：**
- ADMIN 只能移除自己所属的 account 中的用户
- 不能删除账户的最后一个 admin 用户
- 删除开始后，用户 key 立即失效，list_users 不再返回该用户
- 该用户拥有的 Compile 配置和运行历史也会被清理，适用于所有 `compile_store` provider
- 向量删除以删除接口成功为准，不等待远程索引同步；Task 完成后，Count 或查询结果仍可能短暂滞后

##### 3. 使用示例

**HTTP API**

```
DELETE /api/v1/admin/accounts/{account_id}/users/{user_id}
```

```bash
curl -X DELETE http://localhost:1933/api/v1/admin/accounts/acme/users/bob \
  -H "X-API-Key: <root-or-admin-key>"
```

**Python SDK**

```python
import openviking_sdk as ov

client = ov.SyncHTTPClient(api_key="<root-or-admin-key>")
client.initialize()

result = client.admin_remove_user("acme", "bob")
print(f"User deletion task: {result['task_id']}")
```

**TypeScript SDK**

```typescript
await client.adminRemoveUser("account-id", "user-id");
```

**Go SDK**

```go
result, err := client.AdminRemoveUser(ctx, "acme", "bob")
if err != nil {
    return err
}
fmt.Println(result["task_id"])
```

**响应示例**

```json
{
  "status": "ok",
  "result": {
    "account_id": "acme",
    "user_id": "bob",
    "status": "deleting",
    "task_id": "..."
  }
}
```

---

#### set_role

##### 1. 用途与说明

在 USER 与 ADMIN 之间变更账户用户角色，支持提升和降级。该接口仅用于身份管理变更操作。ROOT 可以操作任意账户；ADMIN 只能操作自己的账户。

**处理流程：**
1. 验证请求者具有 ROOT 或 ADMIN 权限，并限制 ADMIN 只能操作自己的账户
2. 调用 API Key Manager 更新用户角色
3. 返回更新后的用户信息

##### 2. 接口和参数说明

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| account_id | str | 是 | - | 工作区 ID |
| user_id | str | 是 | - | 用户 ID |
| role | str | 是 | - | 新角色："admin" 或 "user"，不区分大小写 |

**说明：**
- ROOT 和 ADMIN 可以将用户提升为 ADMIN 或降级为 USER；ADMIN 只能操作自己的账户
- 该接口仅接受 "user" 和 "admin"；ROOT 身份只来自 `server.root_api_key`
- 角色输入不区分大小写：`user`/`User`/`USER` 等价，`admin`/`Admin`/`ADMIN` 等价；存储值和响应值统一为小写。

##### 3. 使用示例

**HTTP API**

```
PUT /api/v1/admin/accounts/{account_id}/users/{user_id}/role
```

```bash
curl -X PUT http://localhost:1933/api/v1/admin/accounts/acme/users/bob/role \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-key>" \
  -d '{"role": "admin"}'
```

**Python SDK**

```python
import openviking_sdk as ov

client = ov.SyncHTTPClient(api_key="<root-key>")
client.initialize()

result = client.admin_set_role(account_id="acme", user_id="bob", role="admin")
print(f"User: {result['user_id']}, new role: {result['role']}")
```

**TypeScript SDK**

```typescript
await client.adminSetRole("account-id", "user-id", "admin");
```

**Go SDK**

```go
result, err := client.AdminSetRole(ctx, "acme", "bob", "admin")
if err != nil {
    return err
}
fmt.Println(result["role"])
```

**响应示例**

```json
{
  "status": "ok",
  "result": {
    "account_id": "acme",
    "user_id": "bob",
    "role": "admin"
  }
}
```

---

#### regenerate_key

##### 1. 用途与说明

生成并保存用户的 API Key。默认随机生成时，更新成功后旧 Key 失效。同一 account、user 和 seed 会生成相同的 Key；轮换密钥时应使用新 seed，或省略 seed。

**处理流程：**
1. 验证请求者具有 ROOT 权限、为本账户的 ADMIN，或为使用个人 API Key 认证的目标 USER
2. 调用 API Key Manager 重新生成用户密钥
3. 随机生成或使用新 seed 时，旧密钥立即失效
4. 返回新的用户密钥

##### 2. 接口和参数说明

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| account_id | str | 是 | - | 工作区 ID |
| user_id | str | 是 | - | 用户 ID |
| seed | str | 否 | `null` | JSON request body 中可选的确定性 API Key seed。传入后，key secret 为 `sha256(user_id + "\0" + seed)` |

**说明：**
- `trusted` 模式下，ROOT/ADMIN 请求返回 HTTP 412（`FAILED_PRECONDITION`），USER 自助轮换返回 HTTP 403，均不生成或修改密钥。
- ADMIN 只能为自己所属的 account 中的用户重新生成密钥
- USER 仅能使用个人 API Key 认证，轮换本 account 下的自身密钥。OAuth、trusted、OIDC 和 LDAP 身份不能使用 USER 自助轮换。
- 随机生成或使用新 seed 时，旧密钥立即失效，需要更新使用该密钥的客户端
- 省略 `seed` 时随机生成新密钥。确定性示例使用 `OV_KEY_SEED` 或 `OV_NEW_KEY_SEED`，运行前需将其设为安全生成的秘密值；Go 示例需导入 `os`。不要把示例变量名直接当作 seed。

##### 3. 使用示例

**HTTP API**

```
POST /api/v1/admin/accounts/{account_id}/users/{user_id}/key
```

```bash
curl -X POST http://localhost:1933/api/v1/admin/accounts/acme/users/bob/key \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-or-admin-key>" \
  -d '{}'
```

**Python SDK**

```python
import openviking_sdk as ov

client = ov.SyncHTTPClient(api_key="<root-or-admin-key>")
client.initialize()

result = client.admin_regenerate_key(
    account_id="acme",
    user_id="bob",
)
print(f"New user key: {result['user_key']}")
```

**TypeScript SDK**

```typescript
console.log(await client.adminRegenerateKey("account-id", "user-id"));
```

**Go SDK**

```go
result, err := client.AdminRegenerateKey(ctx, "acme", "bob")
if err != nil {
    return err
}
fmt.Println(result["user_key"])

seed := os.Getenv("OV_NEW_KEY_SEED")
result, err = client.AdminRegenerateKeyWithOptions(ctx, "acme", "bob", &openviking.AdminRegenerateKeyOptions{
    Seed: &seed,
})
```

**响应示例**

```json
{
  "status": "ok",
  "result": {
    "user_key": "e82d4e0f..."
  }
}
```

---

#### 预留迁移入口

`POST /api/v1/admin/migrate` 为后续迁移需求保留，仅 ROOT 可调用。当前返回
`400 Bad Request`，错误码为 `INVALID_ARGUMENT`，错误消息为
`Data migration is not currently supported.`（当前不支持数据迁移）。

当前没有支持的迁移参数。传入原来的 `{"action":"migrate"}` 或
`{"action":"cleanup"}` 也返回上述错误，不创建任务，不读写迁移数据。
未认证请求返回 `401`；已认证的 ADMIN 或 USER 请求返回 `403`。

```bash
curl -X POST http://localhost:1933/api/v1/admin/migrate \
  -H "X-API-Key: <root-key>"
```

旧 `ov admin migrate` 命令和对应 SDK 方法已移除。

---

<a id="用户添加位置设置"></a>

### 完整示例

#### 典型管理流程

示例包含删除用户和工作区的步骤，只应在测试工作区完整执行；为真实用户开通账号时跳过删除步骤。

```bash
# 步骤 1：ROOT 创建工作区，指定 alice 为首个 admin（需要 --sudo）
ov --sudo admin create-account acme --admin alice
# 返回 alice 的 user_key

# 步骤 2：alice（admin）注册普通用户 bob
# 配置文件中的 api_key 设为 alice 的 user_key，不需要 --sudo
ov admin register-user acme bob --role user
# 返回 bob 的 user_key

# 步骤 3：查看账户下所有用户
ov admin list-users acme

# 步骤 4：ROOT 将 bob 提升为 admin（需要 --sudo）
ov --sudo admin set-role acme bob admin

# 步骤 5：bob 丢失 key，重新生成（旧 key 立即失效）
# alice 作为 admin 可以执行，不需要 --sudo
ov admin regenerate-key acme bob

# 步骤 6：移除用户
ov admin remove-user acme bob

# 步骤 7：删除整个工作区（需要 --sudo）
ov --sudo admin delete-account acme
```

#### HTTP API 等效流程

```bash
# 步骤 1：创建工作区
curl -X POST http://localhost:1933/api/v1/admin/accounts \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-key>" \
  -d '{"account_id": "acme", "admin_user_id": "alice"}'

# 步骤 2：注册用户（使用 alice 的 admin key）
curl -X POST http://localhost:1933/api/v1/admin/accounts/acme/users \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <alice-key>" \
  -d '{"user_id": "bob", "role": "user"}'

# 步骤 3：列出用户
curl -X GET http://localhost:1933/api/v1/admin/accounts/acme/users \
  -H "X-API-Key: <alice-key>"

# 步骤 4：将用户提升为 admin
curl -X PUT http://localhost:1933/api/v1/admin/accounts/acme/users/bob/role \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <alice-key>" \
  -d '{"role": "admin"}'

# 步骤 5：重新生成 key
curl -X POST http://localhost:1933/api/v1/admin/accounts/acme/users/bob/key \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <alice-key>"

# 步骤 6：移除用户
curl -X DELETE http://localhost:1933/api/v1/admin/accounts/acme/users/bob \
  -H "X-API-Key: <alice-key>"

# 步骤 7：删除工作区
curl -X DELETE http://localhost:1933/api/v1/admin/accounts/acme \
  -H "X-API-Key: <root-key>"
```

---

---

## ACL API

ACL 通过独立的 `/api/v1/acl` 接口查询和修改，只适用于 `viking://resources/...` 共享资源。权限模型见[资源访问控制](../../concepts/multi-tenant-and-access.md)。

### 接口

| 方法 | 路径 | 行为 |
|---|---|---|
| GET | `/api/v1/acl?uri={uri}` | 查询直接、继承和有效权限 |
| PUT | `/api/v1/acl` | 设置直接授权、继承模式 |
| POST | `/api/v1/acl/grant` | 设置单个 principal 的直接权限 |
| POST | `/api/v1/acl/revoke` | 删除单个 principal 的直接授权 |
| DELETE | `/api/v1/acl?uri={uri}` | 清空直接授权并恢复 inherit |

**HTTP**

```http
GET /api/v1/acl?uri={uri}
PUT /api/v1/acl
DELETE /api/v1/acl?uri={uri}
POST /api/v1/acl/grant
POST /api/v1/acl/revoke
```

以上操作均要求 `manage`，无权限时返回 403。账号 ADMIN 隐式拥有 manage。

ACL principal 的作用范围是资源所属账号，ACL 不支持跨账号共享资源。在 `api_key` 模式下，指定的用户和组必须已在该账号注册。grant、revoke、替换授权列表和导入时的 ACL 条目包含未知或其他账号的 principal 时返回 400。`user:*` 仅表示同一账号的用户。已删除 principal 的旧授权可通过清空或替换条目移除。

查询响应中的 `result`：

```json
{
  "uri": "viking://resources/project-a",
  "acl_mode": "restricted",
  "direct_entries": [{"principal": "user:bob", "level": "read"}],
  "inherited_entries": [{"principal": "user:*", "level": "manage"}],
  "effective_entries": [{"principal": "user:bob", "level": "read"}]
}
```

修改接口直接返回 ACL report。`set_acl` 请求：

```json
{
  "uri": "viking://resources/project-a",
  "acl_mode": "restricted",
  "entries": [{"principal": "user:bob", "level": "read"}]
}
```

- `entries`：完整替换直接授权；省略则保留；`[]` 清空。
- `acl_mode`：`inherit` 合并直接与继承授权，`restricted` 仅使用直接授权；省略则保留。
- 两个字段至少传一个。继承和有效权限是只读字段。
- principal 支持 `user:{id}`、`group:{id}`、`user:*`，level 支持 `read`、`write`、`manage`。重复 principal 保留最高 level。
- `grant_acl` 请求为 `{uri, principal, level}`；`revoke_acl` 为 `{uri, principal}`；重置使用 `DELETE /api/v1/acl?uri={uri}`。增删单个条目由服务端在锁内完成。

### 创建和写入时设置

`POST /api/v1/resources`、`POST /api/v1/fs/mkdir`、`POST /api/v1/content/write` 都接受顶层 `acl` 字段；支持 tags 的接口中，`acl` 与 `tags`、`tag_mode` 并列：

```json
{
  "acl": {
    "acl_mode": "restricted",
    "entries": [{"principal": "user:bob", "level": "read"}]
  }
}
```

不传 ACL：新节点直接授权为空并继承父目录，已有节点保留原权限。显式传 ACL：新节点要求调用者从父目录继承 manage，已有节点要求自身 manage；在内容修改前校验，write 权限不能用来提权。没有创建者额外权限。

导入只把直接 ACL 设置到最终导入根节点，子节点继承；自动创建的中间父目录不接收该授权。相同内容重新导入也会更新显式传入的 ACL。

账号 `acl.enabled` 默认 false，关闭时按原 namespace 规则访问，ACL 不参与鉴权；开启后共享根目录固定 `user:* = manage` 且不可修改。传入 ACL 不会自动开启账号开关，也不会自动切换 restricted。

ACL 仍保存在 context 索引内，允许短暂不一致，按现有异步任务和 wait 语义生效。独立修改 ACL 要求目标已有 context 记录；本次不增加无向量记录或空文件支持。

### 大小写别名与 ACL

使用 `localfs` 且底层文件系统大小写不敏感时，ACL 按请求 URI 解析权限，底层文件系统可能把仅大小写不同的 URI 解析到同一个真实文件或目录。若别名 URI 的权限判断被放行，后续 `read`、`stat`、`ls`、`write`、`rm`、`cp`、`mv` 等操作可能作用到真实对象。

直观例子：

```bash
# Bob 的目录只给 Bob 权限
ov acl set viking://resources/bob-private --acl-mode restricted --entry user:bob=manage

# Alice 读取精确路径，应返回 403
ov read viking://resources/bob-private/private.md

# 在大小写不敏感的 localfs 上，别名目录可能命中同一个真实目录
ov read viking://resources/BOB-PRIVATE/private.md
ov ls viking://resources/BOB-PRIVATE
ov write viking://resources/BOB-PRIVATE/private.md --content changed --mode replace
```

同一风险也适用于共享资源树中可通过公开 URI 访问的系统生成文件，例如 `.abstract.md` 和 `.overview.md`。例如真实文件是 `viking://resources/bob-private/.overview.md` 时，`viking://resources/BOB-PRIVATE/.OVERVIEW.md` 也可能命中它。未通过公开 URI 暴露的底层内部数据库、队列或锁文件不属于该 URI 别名问题的直接影响范围。

大小写敏感系统上，`BOB-PRIVATE` 和 `bob-private` 是不同路径；别名目标不存在时返回 `NOT_FOUND`，不会触发该问题。

### SDK

```python
acl = {"acl_mode": "restricted", "entries": [{"principal": "user:bob", "level": "read"}]}
client.mkdir(uri, acl=acl)
client.add_resource("./docs", to=uri, options={"acl": acl})
client.write(file_uri, "hello", options={"acl": acl})
report = client.acl_get(uri)
client.acl_set(uri, [], acl_mode="restricted")
client.acl_grant(uri, "user:bob", "read")
client.acl_revoke(uri, "user:bob")
client.acl_delete(uri)
```

异步 Python 使用相同方法名。TypeScript 对应 `aclGet(uri)`、`aclSet`、`aclGrant`、`aclRevoke`、`aclDelete`；创建接口的 options 支持 `acl`，mkdir 使用第三个参数。Go 对应 `ACL(ctx, uri)`、`SetACL`、`SetACLMode`、`GrantACL`、`RevokeACL`、`DeleteACL`，通过 `ACLSpec` 设置创建权限。

---

## 隐私配置

隐私配置在当前用户空间内，按 `category + target_key` 管理技能、会话中的敏感信息（如密钥、凭据等）。配置值变化时会生成版本快照，可查询历史版本并切换生效版本。提交与当前版本相同的值不会创建新版本。
> 本页管理配置值和版本的接口不依赖于[用户 settings](#user-settings) 中的自动处理开关

以下示例使用当前用户的 API Key。trusted 模式需补充部署要求的身份头。读取值的接口和 CLI 命令会返回实际值；树总览和字段元数据接口不返回值。下文的 `***` 仅为示例占位符，不表示接口自动脱敏。

激活版本只改变 OpenViking 保存的配置，不会替外部服务轮换、撤销或恢复密钥。

修改同一用户下同一个 `category + target_key` 的配置需要获取目标写锁。锁被其他操作占用时，接口返回 HTTP 409（`CONFLICT`），不等待锁释放或自动重试本次修改。

### 典型场景

- 为某个 skill 或 session 保存密钥等敏感配置
- 轮换密钥（新版本）
- 回滚到历史版本
- 在读取 skill 或 session 内容时按占位符恢复配置值
- 把密钥挡在模型请求之外（见 [seal_privacy_texts()](#seal-privacy-texts)）

---

### 接口总览

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/v1/privacy-configs` | 列出隐私配置分类 |
| GET | `/api/v1/privacy-configs/tree` | 树形列出当前目标和字段元数据，不返回值 |
| POST | `/api/v1/privacy-configs/scan` | 扫描或修复已存储正文中的登记值 |
| POST | `/api/v1/privacy-configs/seal` | 把调用方提交的文本中已登记的密钥换成引用，可选登记新密钥 |
| GET | `/api/v1/privacy-configs/{category}` | 列出分类下目标 |
| GET | `/api/v1/privacy-configs/{category}/{target_key}` | 获取当前生效配置（meta + current） |
| GET | `/api/v1/privacy-configs/{category}/{target_key}/fields` | 列出不含明文值的安全字段元数据 |
| GET | `/api/v1/privacy-configs/{category}/{target_key}/field?field={field}` | 获取单字段引用；显式选择时返回值 |
| POST | `/api/v1/privacy-configs/resolve` | 按字段 reference/URI 显式读取值 |
| POST | `/api/v1/privacy-configs/{category}/{target_key}` | 写入新版本并激活 |
| PATCH | `/api/v1/privacy-configs/{category}/{target_key}` | 原子合并字段；目标不存在时创建 |
| DELETE | `/api/v1/privacy-configs/{category}/{target_key}` | 删除目标及全部版本 |
| DELETE | `/api/v1/privacy-configs/{category}/{target_key}/field?field={field}` | 删除当前生效配置中的字段 |
| DELETE | `/api/v1/privacy-configs/selector` | 按 target URI 或字段 reference/URI 删除 |
| GET | `/api/v1/privacy-configs/{category}/{target_key}/versions` | 列出版本号 |
| GET | `/api/v1/privacy-configs/{category}/{target_key}/versions/{version}` | 获取指定版本详情 |
| POST | `/api/v1/privacy-configs/{category}/{target_key}/activate` | 激活指定版本 |

---

### 数据结构

#### current（当前生效版本）

```json
{
  "version": 3,
  "category": "skill",
  "target_key": "byted-viking-search-knowledgebase",
  "values": {
    "api_key": "***",
    "base_url": "https://example.com"
  },
  "created_at": "2026-04-27T10:00:00+08:00",
  "created_by": "alice",
  "change_reason": "rotate key"
}
```

#### meta（元信息）

```json
{
  "category": "skill",
  "target_key": "byted-viking-search-knowledgebase",
  "active_version": 3,
  "latest_version": 5,
  "created_at": "2026-04-21T10:00:00+08:00",
  "updated_at": "2026-04-27T10:00:00+08:00",
  "updated_by": "alice",
  "last_accessed_at": "2026-04-27T10:00:00+08:00",
  "labels": {
    "env": "prod"
  }
}
```

#### 输入格式与容量限制

服务端对 HTTP、CLI、Embedded 和内部写入执行同一套验证：

| 项目 | 限制 |
|------|------|
| `category` / `target_key` | 非空、最多 255 个 ASCII 字符；仅允许字母、数字、`_`、`-`、`.`、`@`；禁止 `.`、`..`，`@` 最多一个 |
| Session 的 `target_key` | 当 Session ID 符合上行的限制时，使用 Session ID 作为 `target_key`；否则为 `_` 加 SHA-256 前 24 位十六进制（原始 Session ID 会自动记录在 `labels.session_id`） |
| values 顶层字段 | `category=session` 最多 1024 个；其他类别最多 128 个 |
| 字段名 | 非空、最多 255 UTF-8 字节、禁止控制字符 |
| 单个字符串值 | 最多 64 KiB UTF-8 |
| values 序列化总量 | 最多 1 MiB |
| JSON 嵌套 | 最多 16 层；单个对象或数组最多 4096 项 |
| labels | 最多 64 项，序列化总量最多 64 KiB |
| `change_reason` | 最多 1024 个字符 |

违反限制时返回 `INVALID_ARGUMENT`，`details` 包含字段、原因、实际大小和允许上限。错误信息不会包含敏感值正文。

---

#### scan_privacy_content()

显式扫描一个已经持久化的文件或目录。默认 dry-run，不返回命中的原值；`fix=true` 时替换命中值，并异步刷新相应内容。

```text
POST /api/v1/privacy-configs/scan
```

```json
{
  "uri": "viking://~/resources/project-a",
  "fix": false,
  "node_limit": 1000
}
```

`uri` 必填，服务端刻意不支持按 scope 发起全域扫描。`node_limit` 只能在 1–1000 之间。服务端还强制限制为每个进程同时一个扫描、每秒最多读取 20 个文件、单文件最多 1 MiB、总输入最多 16 MiB、单文件最多记录 1000 个替换、每个命中文件最多返回 32 条引用详情、单次最多修复 100 个文件，并使用协作式 60 秒扫描预算；第二个并发请求返回 `RESOURCE_EXHAUSTED`。修复不会等待语义和向量刷新完成。响应会返回跳过文件计数、截断状态、停止原因和实际生效的限制。重复值对应多个 Privacy 字段时报告 `ambiguous`，不会任意选取引用。
默认按照固定的顺序选择可还原的引用，也可以通过环境变量 `OPENVIKING_PRIVACY_AMBIGUOUS_STRICT=1` 来拒绝这种匹配操作。

---

#### seal_privacy_texts()

把调用方提交的文本中、调用者已登记的值（`credential` 和 `auto` 分类中的值）换成规范引用，并可选地登记识别出的新 token，例如在文本发给模型厂商之前调用。结果不受用户隐私 `mode` 影响，`mode` 为 `off` 时同样生效。供网关、agent 插件等客户端使用。网关的用法见[封存密钥](../../guides/gateway/overview.md)。

```text
POST /api/v1/privacy-configs/seal
```

```json
{
  "texts": [
    {"text": "这是新的 GitHub token ghp_...，以后用它", "enroll": true},
    {"text": "（一段工具输出）"}
  ]
}
```

```json
{
  "status": "ok",
  "result": {
    "revision": "4f0c...-9a1b...",
    "texts": [
      {
        "text": "这是新的 GitHub token {{ov_privacy:alice:viking://~/privacy/auto/github-k3j2m8#/values/token}}，以后用它",
        "replaced": [
          {"start": 18, "end": 58, "reference": "{{ov_privacy:alice:viking://~/privacy/auto/github-k3j2m8#/values/token}}", "created": true, "temporary": true}
        ]
      },
      null
    ]
  }
}
```

**请求**

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `texts` | array | 是 | 1–1024 项，所有文本的 UTF-8 大小合计不超过 16 MiB |
| `texts[].text` | string | 是 | 要封存的文本 |
| `texts[].enroll` | bool | 否（默认 `false`） | 同时登记识别出的、尚未登记的 token，见下文**自动登记** |

**响应**

| 字段 | 说明 |
|------|------|
| `result.revision` | 不透明字符串，每次写入 `credential` 或 `auto` 以及 `never_mask`、`custom_rules` 变化后都会改变，且已包含本次调用的登记。只用于相等比较，例如作为缓存键的一部分 |
| `result.texts[i]` | 为 `null` 表示该文本没有任何替换，调用方保留原文 |
| `result.texts[i].text` | 值已换成引用的文本 |
| `result.texts[i].replaced[].start`、`end` | 原文中的 Unicode 码点偏移，`end` 不含 |
| `result.texts[i].replaced[].reference` | 替换该片段的规范引用 |
| `result.texts[i].replaced[].temporary` | 当且仅当引用位于 `auto` 分类时为 true，即该值尚未以正式名字保存。它只取决于返回的 `revision` 时刻的保险库内容，调用方可以按该 revision 缓存 |
| `result.texts[i].replaced[].created` | 本次调用新登记的值，在请求内任何文本中的每次出现都为 true。它只是关于本次调用的统计，不要缓存它，也不要据此做决定 |

**匹配哪些值**

- 匹配规则与落盘路径一致：只匹配不短于 6 个字符的字符串值，排除 `never_mask`，跳过已有的 <code v-pre>{{ov_privacy:...}}</code> 片段，歧义处理也相同。
- 已登记的值包括 `credential` 分类中的值，以及存放自动登记值的 `auto` 分类中的值（见**自动登记**）。落盘路径的替换不看 `auto`。
- 与落盘路径不同，seal 还会匹配每个目标早先存储的各版本中的值，因此轮换后仍留在对话历史里的旧 token 会继续被替换。旧值换成其字段的引用，与当前值得到的引用相同。同一个值由多个字段持有时，`credential` 字段优先于 `auto` 字段；同一分类内，当前值优先于旧值。删除目标会一并删除其历史，其值随后不再被替换。

**自动登记**

- `enroll: true` 的文本中，内置探测规则和用户 `custom_rules` 识别出的、尚未登记的 token（排除 `never_mask`）会各自登记为 `auto` 分类中的一个新目标：名称为 `<规则名>-<随机后缀>`，字段为 `token`，label 为 `{"ov.rule": "<规则名>"}`，引用为 <code v-pre>{{ov_privacy:&lt;owner&gt;:viking://~/privacy/auto/&lt;target&gt;#/values/token}}</code>。
- 同一个值总是得到同一个引用，跨 worker 也一样。本次调用新登记的值，在请求内任何文本中的每次出现都返回 `created: true`。
- 单次调用最多登记 1024 个新值，超出时返回 `RESOURCE_EXHAUSTED`，且一个都不登记。登记是幂等的，超时的调用方直接重试即可。

要给自动登记的条目起正式名字，把它的引用作为值写入（见 [upsert_privacy_config()](#upsert-privacy-config)），`auto` 中的条目随后会被删除。除此之外，`auto` 中的条目会一直保留并不断累积；它们可以像其他目标一样列出、解析和删除。只有 seal 接口会写入 `auto`：以 `category=auto` 调用 upsert 或 patch 会以 `INVALID_ARGUMENT` 拒绝。

**错误**

| 情况 | 错误 |
|------|------|
| `texts` 少于 1 项或多于 1024 项 | `INVALID_ARGUMENT` |
| 所有文本的 UTF-8 大小合计超过 16 MiB | `RESOURCE_EXHAUSTED` |
| 需要登记的新值超过 1024 个 | `RESOURCE_EXHAUSTED`，一个都不登记 |
| 整个请求的替换总数超过 10000 | `RESOURCE_EXHAUSTED` |

- 出错时只返回错误，不会原样返回文本。
- 调用方应把任何非 `ok` 的结果（包括旧版本服务端返回的 HTTP 404）视为失败，不要转发原文。

---

#### list_privacy_categories()

列出当前用户下已有隐私配置的分类。

**HTTP API**

```
GET /api/v1/privacy-configs
```

```bash
curl -X GET http://localhost:1933/api/v1/privacy-configs \
  -H "X-API-Key: your-key"
```

**响应**

```json
{
  "status": "ok",
  "result": ["session", "skill"]
}
```

只返回已有配置的分类，有过自动登记后也包括 `auto`；Session 未提取到原值时，不会创建对应的 Privacy 配置。

---

#### list_privacy_tree()

一次请求列出当前用户的分类、目标、当前生效版本号和字段元数据。
不返回历史版本或任何保存的值，没有 current 快照的目标会被跳过。

**HTTP API**

```text
GET /api/v1/privacy-configs/tree
```

可选查询参数 `category` 将结果限制在一个分类。非法标识符返回 `INVALID_ARGUMENT`。
空存量返回 `categories: []`；过滤的分类不存在时返回该分类和 `targets: []`。
HTTP 接口和 `ov privacy tree` 列出全部分类；MCP 工具 `privacy_tree` 只有在以 `category="auto"` 调用时才列出 `auto` 分类。

```bash
curl "http://localhost:1933/api/v1/privacy-configs/tree?category=credential" \
  -H "X-API-Key: your-key"
```

**响应**

```json
{
  "status": "ok",
  "result": {
    "owner_user_id": "alice",
    "categories": [{
      "category": "credential",
      "targets": [{
        "target_key": "github",
        "version": 3,
        "fields": [{
          "field": "pat",
          "configured": true,
          "reference": "{{ov_privacy:alice:viking://~/privacy/credential/github#/values/pat}}"
        }]
      }]
    }]
  }
}
```

值为 `null` 或空字符串时，`configured` 为 false；其他值（包括 `false` 和 `0`）均为已配置。
API 始终返回绑定当前 owner 的 reference。CLI 的表格输出仅在设置 `--references`
时展示引用；JSON 输出保留全部元数据。

---

#### list_privacy_targets()

列出分类下的 target_key。

**HTTP API**

```
GET /api/v1/privacy-configs/{category}
```

```bash
curl -X GET http://localhost:1933/api/v1/privacy-configs/skill \
  -H "X-API-Key: your-key"
```

**响应**

```json
{
  "status": "ok",
  "result": ["byted-viking-search-knowledgebase"]
}
```

---

#### get_privacy_current()

获取 target 当前生效配置（`meta + current`）。

**HTTP API**

```
GET /api/v1/privacy-configs/{category}/{target_key}
```

```bash
curl -X GET "http://localhost:1933/api/v1/privacy-configs/skill/byted-viking-search-knowledgebase" \
  -H "X-API-Key: your-key"
```

**响应**

```json
{
  "status": "ok",
  "result": {
    "meta": {
      "category": "skill",
      "target_key": "byted-viking-search-knowledgebase",
      "active_version": 3,
      "latest_version": 5
    },
    "current": {
      "version": 3,
      "category": "skill",
      "target_key": "byted-viking-search-knowledgebase",
      "values": {
        "api_key": "***",
        "base_url": "https://example.com"
      }
    }
  }
}
```

> 若 target 不存在，返回 `NOT_FOUND`。

---

#### list_privacy_fields()

列出当前生效字段的名称、配置状态和 owner-bound reference，不返回任何明文值。CLI 在 `reference` 或 `resolve` 的 category 形式省略字段时使用该接口：仅当 target 恰好有一个字段时自动推断；存在多个字段时列出可选项并要求显式指定。

```text
GET /api/v1/privacy-configs/{category}/{target_key}/fields
```

```json
{
  "status": "ok",
  "result": {
    "owner_user_id": "alice",
    "category": "credential",
    "target_key": "github-prod",
    "version": 1,
    "fields": [
      {
        "field": "pat",
        "configured": true,
        "reference": "{{ov_privacy:alice:viking://~/privacy/credential/github-prod#/values/pat}}"
      }
    ]
  }
}
```

---

#### get_privacy_field()

获取当前生效版本中的单个字段。默认只返回带 owner 的引用和配置状态，不返回实际值；`reveal=true` 是供立即使用场景显式读取单字段的接口。

**HTTP API**

```text
GET /api/v1/privacy-configs/{category}/{target_key}/field?field={field}&reveal=false
```

默认响应：

```json
{
  "status": "ok",
  "result": {
    "owner_user_id": "alice",
    "category": "credential",
    "target_key": "github-prod",
    "field": "api_key",
    "version": 1,
    "configured": true,
    "reference": "{{ov_privacy:alice:viking://~/privacy/credential/github-prod#/values/api_key}}"
  }
}
```

传入 `reveal=true` 时，响应额外包含该字段的 `value`。接口不会返回同一 target 的其他字段。target 或 field 不存在时返回 `NOT_FOUND`。

也可以将 owner-bound reference 或字段 URI 传给统一解析接口：

```text
POST /api/v1/privacy-configs/resolve
```

```json
{"selector":"{{ov_privacy:alice:viking://~/privacy/credential/github-prod#/values/api_key}}"}
```

字段 URI 支持 `viking://~/privacy/...#/values/...` 和显式 `viking://user/{user_id}/privacy/...#/values/...`。显式 owner 与当前身份不一致时返回 `PERMISSION_DENIED`。

OpenViking 生成、保存和返回的 canonical reference 始终不带空格。解析器兼容双左花括号后和双右花括号前的空格或 Tab，例如 <code>&#123;&#123; ov_privacy:alice:... &#125;&#125;</code>，解析后仍规范化为 <code>&#123;&#123;ov_privacy:alice:...&#125;&#125;</code>；owner、URI 和路径字段内部不允许插入空白。

---

#### upsert_privacy_config()

写入新版本并将其设为当前生效版本。

**行为说明**

- `values` 完整替换该版本的键值；本次省略的 key 不会出现在新快照中
- 传入新 key 会直接写入（允许新增）
- 若与当前版本完全一致，则复用当前版本号，不新建版本
- 顶层字符串值整串恰好是调用者自己 `credential` 或 `auto` 分类中某个字段的引用时，服务端写入该字段的当前值，而不是引用文本。目标不存在时相当于改名，目标已存在时相当于轮换并生成新版本。来源在 `auto` 中时，写入成功后会删除它（删除失败不影响本次写入）；来源在 `credential` 中时保留。写入目标不能位于 `auto`
- 请求中至少有一个值是这样的引用时，响应的 `values` 中每个已存储的值都换成该字段自己的规范引用，因此不会回显被复制的明文（`ov privacy upsert` 的表格和 JSON 输出也一样）。只含普通值的请求仍照旧返回存储的值
- 其他包含引用的顶层字符串值一律以 `INVALID_ARGUMENT` 拒绝：指向其他分类或其他用户、指向不存在的目标或字段，或嵌在更长字符串中；嵌套在对象或数组值中的引用不检查，按原样保存。PATCH、MCP `privacy_upsert` 工具和 CLI 同样适用
- 目标可以在 label `description` 中保存一段简短说明。`list_privacy_tree()` 会在带有说明的目标上返回它，其他 label 不在树中返回。MCP `privacy_upsert` 工具接受可选的 `description` 参数（最多 500 个字符），设置该 label 并保留其他 label；不传时 label 保持不变。CLI 可通过 `--labels-json '{"description":"..."}'` 设置

**HTTP API**

```
POST /api/v1/privacy-configs/{category}/{target_key}
```

**请求体**

| 字段 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| values | object | 是 | - | 隐私配置键值 |
| change_reason | string | 否 | "" | 变更原因 |
| labels | object | 否 | null | 元信息标签 |

```bash
curl -X POST "http://localhost:1933/api/v1/privacy-configs/skill/byted-viking-search-knowledgebase" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "values": {
      "api_key": "secret-2",
      "base_url": "https://example.com",
      "region": "cn"
    },
    "change_reason": "rotate key",
    "labels": {
      "env": "prod"
    }
  }'
```

**响应**

```json
{
  "status": "ok",
  "result": {
    "version": 4,
    "category": "skill",
    "target_key": "byted-viking-search-knowledgebase",
    "values": {
      "api_key": "secret-2",
      "base_url": "https://example.com",
      "region": "cn"
    },
    "change_reason": "rotate key"
  }
}
```

---

#### patch_privacy_config()

在服务端 target 锁内将 `values` 合并到当前配置。target 不存在时以空对象为基础创建版本 1；target 已存在时保留未涉及的字段并创建新版本。读取、合并和写入在同一把锁内完成，并发更新不同字段不会因客户端 read-modify-write 丢失。

```text
PATCH /api/v1/privacy-configs/{category}/{target_key}
```

```json
{
  "values": {"pat": "github_pat_..."},
  "change_reason": "configure GitHub PAT"
}
```

指向 `credential` 或 `auto` 字段的整串引用会和 upsert 一样被换成被引用字段的值，因此只持有引用的模型也能在看不到明文的情况下改名或轮换凭据。与 upsert 一样，此时响应中的每个值都显示为其字段的引用。例如，下面的请求体把一个自动登记的 token 保存为 `pat`：

```json
{"values": {"pat": "{{ov_privacy:alice:viking://~/privacy/auto/github-k3j2m8#/values/token}}"}}
```

CLI 规范参数 `--field` 与 `--field-*` 使用该接口，不在 CLI 中预读 current；`--key` 与 `--key-*` 继续作为兼容别名：

```bash
ov privacy upsert credential github --field-pat 'github_pat_...'
```

---

#### delete_privacy_config()

删除一个 target 的当前值、元信息和完整版本历史。重复删除是安全的：目标不存在时返回 `deleted: false`。

```text
DELETE /api/v1/privacy-configs/{category}/{target_key}
```

```json
{
  "status": "ok",
  "result": {
    "category": "credential",
    "target_key": "github-prod",
    "deleted": true
  }
}
```

字段删除只影响当前生效配置，对外不要求指定版本。删除后仍有字段时，实现会发布一个移除该字段的新 active 快照，已有历史版本继续保留；删除最后一个字段时会直接删除整个 target，包括当前值、元信息和全部历史，并返回 `target_deleted: true`。

```text
DELETE /api/v1/privacy-configs/{category}/{target_key}/field?field={field}
```

target URI、字段 URI 和 owner-bound reference 也可以通过以下接口删除：

```text
DELETE /api/v1/privacy-configs/selector
```

```json
{"selector":"viking://~/privacy/credential/github-prod#/values/api_key"}
```

---

#### list_privacy_versions()

列出 target 的所有版本号。

**HTTP API**

```
GET /api/v1/privacy-configs/{category}/{target_key}/versions
```

```bash
curl -X GET "http://localhost:1933/api/v1/privacy-configs/skill/byted-viking-search-knowledgebase/versions" \
  -H "X-API-Key: your-key"
```

**响应**

```json
{
  "status": "ok",
  "result": [1, 2, 3, 4]
}
```

> 若 target 不存在，返回 `NOT_FOUND`。

---

#### get_privacy_version()

获取某个历史版本详情。

**HTTP API**

```
GET /api/v1/privacy-configs/{category}/{target_key}/versions/{version}
```

```bash
curl -X GET "http://localhost:1933/api/v1/privacy-configs/skill/byted-viking-search-knowledgebase/versions/2" \
  -H "X-API-Key: your-key"
```

**响应**

```json
{
  "status": "ok",
  "result": {
    "version": 2,
    "category": "skill",
    "target_key": "byted-viking-search-knowledgebase",
    "values": {
      "api_key": "secret-1",
      "base_url": "https://example.com"
    }
  }
}
```

> 若 target/version 不存在，返回 `NOT_FOUND`。

---

#### activate_privacy_version()

切换当前生效版本。

**HTTP API**

```
POST /api/v1/privacy-configs/{category}/{target_key}/activate
```

**请求体**

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| version | int | 是 | 要激活的版本号 |

```bash
curl -X POST "http://localhost:1933/api/v1/privacy-configs/skill/byted-viking-search-knowledgebase/activate" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"version": 2}'
```

**响应**

```json
{
  "status": "ok",
  "result": {
    "version": 2,
    "category": "skill",
    "target_key": "byted-viking-search-knowledgebase",
    "values": {
      "api_key": "secret-1",
      "base_url": "https://example.com"
    }
  }
}
```

> 若 target/version 不存在，返回 `NOT_FOUND`。

---

### CLI 快速操作

```bash
# 分类/目标
ov privacy categories
ov privacy list skill
ov privacy list session

# 树形盘点当前目标和字段，不显示值
ov privacy tree
ov privacy tree --category credential --references
ov privacy tree --output json

# 当前生效配置（支持快捷形式）
ov privacy get skill byted-viking-search-knowledgebase
ov privacy skill byted-viking-search-knowledgebase

# 默认只取得 owner 绑定引用，不返回实际值；仅有一个字段时可省略 field
ov privacy reference credential github-prod
ov privacy reference credential github-prod api_key

# 显式读取当前生效版本中的一个字段，省略规则相同
ov privacy resolve credential github-prod
ov privacy resolve credential github-prod api_key
ov privacy resolve '{{ov_privacy:alice:viking://~/privacy/credential/github-prod#/values/api_key}}'
ov privacy resolve 'viking://~/privacy/credential/github-prod#/values/api_key'

# 更新（整包 JSON）
ov privacy upsert skill byted-viking-search-knowledgebase \
  --values-json '{"api_key":"secret-2","base_url":"https://example.com"}'

# 从本地 JSON 文件读取值，避免把值直接写入命令参数
ov privacy upsert skill byted-viking-search-knowledgebase --values-file ./privacy-values.json

# 更新单个 field；target 不存在时直接创建，存在时在服务端原子合并
ov privacy upsert skill byted-viking-search-knowledgebase \
  --field-api_key secret-3

# 版本查询与切换
ov privacy versions skill byted-viking-search-knowledgebase
ov privacy version skill byted-viking-search-knowledgebase 2
ov privacy activate skill byted-viking-search-knowledgebase 2

# 删除目标及全部版本；非交互环境必须显式 --yes
ov privacy delete credential github-prod --yes
ov privacy delete 'viking://~/privacy/credential/github-prod' --yes

# 删除当前字段；历史快照仍保留
ov privacy delete credential github-prod api_key --yes
ov privacy delete '{{ov_privacy:alice:viking://~/privacy/credential/github-prod#/values/api_key}}' --yes

# 存量内容扫描必须指定一个 URI，默认为 dry-run；--fix 才会改写
ov privacy scan --uri viking://~/resources/project-a
ov privacy scan --uri viking://~/resources/project-a --fix --node-limit 500
```

#### 使用 Privacy 引用运行外部命令

`ov privacy run` 支持调用方或 Agent 直接使用 Privacy 引用（<code v-pre>{{ov_privacy:...}}</code>，可通过 `ov privacy reference` 或 `ov privacy tree --references` 获取）来运行本地外部命令（如 `gh`、`curl`）。在启动外部命令前，`ov privacy run` 会先解析环境变量或参数中的引用并注入敏感值；外部命令输出到 `stdout`/`stderr` 的内容中，匹配的敏感值也会被实时替换为对应的 Privacy 引用。

> 输出替换仅作用于该外部命令的 `stdout` 和 `stderr`，不会处理其写入文件或发送到网络的内容。

```bash
# 1. 通过环境变量传入（推荐，避免敏感值出现在进程参数中）
ov privacy run --env GITHUB_TOKEN='{{ov_privacy:alice:viking://~/privacy/credential/github-prod#/values/api_key}}' -- gh api user

# 2. 从文件批量加载（每行一条 NAME={{ov_privacy:...}}，支持成对引号与 # 注释）
ov privacy run --env-file ./privacy.env -- gh api user

# 3. 直接嵌在外部命令的单个参数中
ov privacy run -- curl -H 'Authorization: Bearer {{ov_privacy:alice:viking://~/privacy/credential/github-prod#/values/api_key}}' https://api.example.com

# 4. 需要管道或重定向时显式调用 sh -c，并通过环境变量传入引用
ov privacy run --env GITHUB_TOKEN='{{ov_privacy:alice:viking://~/privacy/credential/github-prod#/values/api_key}}' -- \
  sh -c 'curl -sS -H "Authorization: Bearer $GITHUB_TOKEN" https://api.example.com | jq .login'
```

> 在上面的示例 3 和 4 中，敏感值最终都会进入 `curl` 的进程参数（示例 3 由 `ov privacy run` 替换参数中的引用，示例 4 由 `sh` 展开 `$GITHUB_TOKEN`），可能会被本机其他进程、其他容器或宿主机看到。因此，建议优先使用 `--env` / `--env-file` 让目标程序直接读取环境变量（如示例 1、2），也可以设置 `OPENVIKING_PRIVACY_RUN_STRICT=1` 禁止在 `ov privacy run` 的命令参数中使用引用。

---

---

## 相关文档

- [HTTP API 与 SDK 约定](overview.md)
- [CLI 命令参考](../cli/ov.md)
