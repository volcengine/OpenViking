---
description: 添加、列出、读取、审计、检索、校验、更新和删除 Agent 技能（Skills）的 HTTP API 与 SDK 参考。
---

# 技能 API

OpenViking 负责存储、索引、检索和管理 Skill 包（任务指令与辅助文件）；激活、工具权限与执行由消费方 Agent 或 Harness 负责。通用内容/文件系统写入和快照恢复不能绕过本 API 修改技能包。

技能存放在当前认证用户的私有根 `viking://user/{user_id}/skills/`（个人目录别名 `viking://~/skills/`）或账号共享根 `viking://agent/skills/`。新增目标优先级：请求 `target_uri` → 用户 `add_targets.skill_uri` → 服务端 `user_config_defaults.add_targets.skill_uri` → 用户私有根。不支持无 uid 的 `viking://user/skills/` 及 peer-scoped skill 根。

`SKILL.md` 编写规范与使用流程见 [技能与 Agent 进化指南](../../features/skills.md)；鉴权、SDK 初始化、标准响应格式和错误码见 [HTTP API 与 SDK 约定](overview.md)。

## 端点总览

| 方法 | 路径 | 权限 | 说明 |
|---|---|---|---|
| `POST` | `/api/v1/skills` | `USER / ADMIN` | 安装技能或预览集合（`list_only=true`） |
| `GET` | `/api/v1/skills` | `USER / ADMIN` | 列出私有与共享根下已安装技能 |
| `GET` | `/api/v1/skills/{skill_name}` | `USER / ADMIN` | 读取分级内容、文件清单、来源或完整性哈希 |
| `PUT` | `/api/v1/skills/{skill_name}` | `USER / ADMIN` | 整包替换技能或按 Git 来源刷新 |
| `DELETE` | `/api/v1/skills/{skill_name}` | `USER / ADMIN` | 递归删除技能包及关联隐私配置 |
| `POST` | `/api/v1/skills/find` | `USER / ADMIN` | 按技能包归并的语义检索 |
| `POST` | `/api/v1/skills/validate` | `USER / ADMIN` | 校验结构化数据或 `SKILL.md` 文本 |
| `GET` | `/api/v1/skills/{skill_name}/audit` | `USER / ADMIN` | 查询归属人与追加式修改时间线 |

## 技能包管理

### 添加技能

`POST /api/v1/skills` · 权限：`USER / ADMIN`

安装一个或多个 Skill 包（`list_only=true` 时仅预览可发现的技能），并排队执行整包摘要与索引（主目录 L0 来自元数据、L1 来自 `SKILL.md`，辅助文件与子目录进入摘要和向量流程；嵌套 `SKILL.md` 视为附件）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `data` | Body | any | 条件必填 | `null` | 内联 `SKILL.md` 文本、结构化对象（`name`、`description`、`content`）、MCP Tool 对象（含 `inputSchema`，自动转换且 `_` → `-`）或 Git / GitHub tree URL；与 `temp_file_id` 二选一，裸 HTTP 拒绝宿主机本地路径且不自动解析 `.json` 文件 |
| `temp_file_id` | Body | string | 条件必填 | `null` | 通过 `POST /api/v1/resources/temp_upload` 上传本地 `SKILL.md` 或目录 ZIP 得到的 ID（与 `data` 同传时优先消费临时上传） |
| `target_uri` | Body | string | 否 | 按优先级解析 | 目标 skills 根（`viking://~/skills` 或 `viking://agent/skills`）；拒绝 `to`/`parent`/`root_uri` |
| `skills` | Body | string[] | 否 | `[]` | 从目录或 Git 集合按子目录名筛选技能（`[]` 或 `["*"]` 安装全部） |
| `as_item` | Body | bool | 否 | `false` | 首次安装时将 Skill 目录声明为 [Item](retrieval.md#item-search-preview) |
| `list_only` | Body | bool | 否 | `false` | 仅预览文件、目录或 Git 来源中可发现的技能而不安装（返回 `skills[]` 与 `total`） |
| `source_metadata` | Body | object | 否 | 自动生成 | 写入 `.source.json` 的来源跟踪信息（区别于 frontmatter `metadata`） |
| `auth_config` | Body | object | 否 | 不传 | 仅本次 HTTPS Git 请求使用的鉴权：非空 `token`，可选非空 `username`（默认 `oauth2`）；支持 `list_only`。拒绝内联/上传来源、非 HTTPS URL、null/无效鉴权及未知鉴权字段 |
| `wait` | Body | bool | 否 | `false` | 阻塞等待后台摘要与索引完成（返回 `queue_status`）；建议改为轮询 `task_id` |
| `timeout` | Body | float | 否 | `null` | 已废弃：兼容保留并忽略；请在 HTTP 客户端配置超时 |
| `telemetry` | Body | bool \| object | 否 | `false` | 是否返回操作遥测摘要 |

Git 账密只通过顶层 `auth_config` 传递，不得放入 URL 或 `source_metadata`；显式鉴权的 Git URL 不得包含查询字符串或片段；不会写入来源元数据或任务。显式无效账密不会回退到环境中的身份。技能 POST/PUT 请求与响应体不进入 HTTP body-dump 诊断。

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/skills \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"data": {"name": "search-web", "description": "Search the web", "content": "# search-web\n\nSearch current web sources."}, "target_uri": "viking://~/skills"}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "status": "success",
    "root_uri": "viking://user/alice/skills/search-web",
    "uri": "viking://user/alice/skills/search-web",
    "name": "search-web",
    "auxiliary_files": 2,
    "task_id": "tsk_01j9x"
  }
}
```

**返回字段**：单个安装返回 `status`、`root_uri`、`uri`、`name`、`auxiliary_files` 与 `task_id`，须轮询 `GET /api/v1/tasks/{task_id}`（[后台任务 API](system-and-ops.md)）至 `completed` 并显式处理 `failed`/`cancelled`。多技能安装返回非原子的 `{"installed": [...], "total": N}`；`list_only=true` 返回 `{"skills": [{"name", "description", "path"}], "total": N}`。注意：`SKILL.md` frontmatter 使用连字符 `allowed-tools`，API 摘要返回 `allowed_tools`（`[]` 无法区分未声明与显式空列表，执行前应读取完整 `SKILL.md`）。Python 与 Node.js SDK 会自动通过 `temp_upload` 上传本地路径（仅分布式共享临时存储需要 `upload_mode=shared`），并将 `skills`/`list_only`/`source_metadata` 放入 `options["extra"]`（TS 为 `extra`，Go 为 `Extra`）。常见错误：`400 INVALID_ARGUMENT` / `INVALID_URI`（未知字段、本地路径、目标非法）、`500 PROCESSING_ERROR`。
**SDK**：Python `client.add_skill(data, wait=False, options=...)` · TypeScript `client.addSkill(data, options)` · Go `client.AddSkill(ctx, data, opts)`

### 列出技能

`GET /api/v1/skills` · 权限：`USER / ADMIN`

列出指定根下的已安装技能；省略 `target_uri` 时合并私有根与账号共享根，不合并同名技能。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `node_limit` | Query | int | 否 | `1000` | 每个技能根最大扫描目录条目数（`<= 0` 回退为 `1000`） |
| `target_uri` | Query | string | 否 | `null` | 指定技能根（省略时合并 `viking://user/{user_id}/skills` 与 `viking://agent/skills`） |

**请求示例**

```bash
curl "http://localhost:1933/api/v1/skills?node_limit=1000" -H "X-API-Key: your-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "root_uris": ["viking://user/alice/skills", "viking://agent/skills"],
    "skills": [
      {
        "type": "skill",
        "name": "search-web",
        "uri": "viking://user/alice/skills/search-web",
        "root_uri": "viking://user/alice/skills/search-web",
        "skill_md_uri": "viking://user/alice/skills/search-web/SKILL.md",
        "description": "Search the web",
        "tags": ["web"],
        "allowed_tools": [],
        "owner_user_id": "alice",
        "created_by": "alice",
        "created_at": "2026-04-20T09:00:00Z",
        "updated_by": "alice",
        "updated_at": "2026-04-20T09:00:00Z",
        "current_revision": "9f86d081884c7d659a2feaa0c55ad015"
      }
    ],
    "total": 1
  }
}
```

**返回字段**：省略 `target_uri` 时返回 `root_uris[]`，指定时返回单个 `root_uri`；跨作用域同名技能通过 `root_uri` 区分。归属与变更摘要字段（`owner_user_id`、`created_by`/`created_at`、`updated_by`/`updated_at`、`current_revision`）在无历史记录的旧技能中为 `null`。常见错误：`400 INVALID_URI` / `INVALID_ARGUMENT`。
**SDK**：Python `client.list_skills(node_limit=1000, target_uri=...)` · TypeScript `client.listSkills(options)` · Go `client.ListSkills(ctx, opts)`

### 获取技能详情

`GET /api/v1/skills/{skill_name}` · 权限：`USER / ADMIN`

读取单个技能的元数据及可选 L0/L1/L2 内容、递归文件清单、来源信息、完整性哈希和变更历史。查找顺序为：先 `target_uri`（若指定），再私有根，再共享根（存在同名技能时请核对返回的 `root_uri`）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `skill_name` | Path | string | 是 | — | 技能名称 |
| `target_uri` | Query | string | 否 | `null` | 优先查找的 skills 根（未命中时回退至私有与共享根；亦支持系统示例根） |
| `level` | Query | int | 否 | `null` | `0` abstract、`1` overview、`2` `SKILL.md`；省略返回全部三层 |
| `include_content` | Query | bool | 否 | `null` | `true` 返回 `content` 与 `content_sha256`；`false` 在省略 `level` 时隐藏正文（`level=2` 始终返回正文） |
| `include_files` | Query | bool | 否 | `true` | 返回递归文件与目录清单（`name`、`path`、`uri`、`is_dir`、`kind`） |
| `include_integrity` | Query | bool | 否 | `false` | 树锁内一致性快照（需配合 `include_files=true`）：附带 `revision`、`files[].size`、`files[].sha256`、`visible_content_sha256`、`stored_content_sha256`（不含 `.source.json`）。上限：512 条目、单文件 16 MiB、总计 64 MiB、并发 8。仅 HTTP 与 Python SDK 暴露 |
| `include_source` | Query | bool | 否 | `false` | 返回 `.source.json` 来源信息（无记录时 `source.tracked=false`） |

**请求示例**

```bash
curl "http://localhost:1933/api/v1/skills/search-web?include_content=true&include_files=true&include_integrity=true" \
  -H "X-API-Key: your-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "type": "skill",
    "name": "search-web",
    "uri": "viking://user/alice/skills/search-web",
    "root_uri": "viking://user/alice/skills/search-web",
    "skill_md_uri": "viking://user/alice/skills/search-web/SKILL.md",
    "description": "Search the web",
    "tags": ["web"],
    "allowed_tools": [],
    "abstract": "name: search-web\ndescription: Search the web",
    "overview": "# search-web\n\nSearch current web sources.",
    "content": "---\nname: search-web\ndescription: Search the web\n---\n\n# search-web",
    "content_sha256": "e3b0c44298fc1c149afbf4c8996fb924",
    "revision": "a4f8b92c71d0e5c1f32ab89014cdef01",
    "files": [
      {"name": "SKILL.md", "uri": "viking://user/alice/skills/search-web/SKILL.md", "path": "SKILL.md", "is_dir": false, "kind": "definition", "size": 74, "sha256": "e3b0c44298fc1c149afbf4c8996fb924"}
    ],
    "owner_user_id": "alice",
    "created_by": "alice",
    "created_at": "2026-04-20T09:00:00Z",
    "updated_by": "alice",
    "updated_at": "2026-04-20T09:00:00Z",
    "current_revision": "9f86d081884c7d659a2feaa0c55ad015",
    "history": []
  }
}
```

**返回字段**：`files[].kind` 取值为 `"definition"`、`"summary"`、`"auxiliary"` 或 `"directory"`。只要返回 `content` 就附带 `content_sha256`；`revision` 为排序后完整性清单的哈希（并非 Git commit）。常见错误：`404 NOT_FOUND`、`400 INVALID_ARGUMENT`（`level` 或名称非法）、`429 RESOURCE_EXHAUSTED`（完整性清单超限）。
**SDK**：Python `client.get_skill(skill_name, ...)` · TypeScript `client.getSkill(name, options)` · Go `client.GetSkill(ctx, skillName, opts)`

### 更新技能

`PUT /api/v1/skills/{skill_name}` · 权限：`USER / ADMIN`

整包替换现有技能（非重命名或局部 patch，新内容 `name` 须与 `skill_name` 一致且包含所有需保留的辅助文件），或按已记录的 Git 来源刷新。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `skill_name` | Path | string | 是 | — | 已有技能名称（须与替换内容中的 `name` 一致） |
| `data` | Body | any | 条件必填 | `null` | 替换用的内联 `SKILL.md`、结构化/MCP 对象或 Git URL；与 `temp_file_id`、`from_source=true` 三选一 |
| `temp_file_id` | Body | string | 条件必填 | `null` | 通过 `POST /api/v1/resources/temp_upload` 上传的替换包 ID |
| `from_source` | Body | bool | 条件必填 | `false` | 按 `.source.json` 中记录的 Git 仓库、ref 和子目录重新拉取（不可与 `data` 或 `temp_file_id` 同时使用） |
| `target_uri` | Body | string | 否 | `null` | 优先查找的 skills 根（与「获取技能详情」共用私有 → 共享回退顺序） |
| `source_metadata` | Body | object | 否 | 自动生成 | 写入 `.source.json` 的更新后来源信息 |
| `auth_config` | Body | object | 否 | 不传 | 与添加技能相同的请求级 token 对象；要求 `from_source=true` 且已记录 HTTPS Git 来源。每次手动刷新须重新提供 |
| `wait` | Body | bool | 否 | `false` | 等待后台摘要与索引完成；建议改为轮询 `task_id` |
| `timeout` | Body | float | 否 | `null` | 已废弃：兼容保留并忽略 |
| `telemetry` | Body | bool \| object | 否 | `false` | 是否返回操作遥测摘要 |

**请求示例**

```bash
curl -X PUT http://localhost:1933/api/v1/skills/search-web \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"data": {"name": "search-web", "description": "Search the web", "content": "# search-web\n\nUpdated instructions."}}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "status": "success",
    "action": "update",
    "root_uri": "viking://user/alice/skills/search-web",
    "uri": "viking://user/alice/skills/search-web",
    "name": "search-web",
    "auxiliary_files": 0,
    "task_id": "tsk_01j9y"
  }
}
```

**返回字段**：与「添加技能」响应结构一致并附 `"action": "update"`；轮询 `GET /api/v1/tasks/{task_id}` 至 `completed` 并处理 `failed`/`cancelled`。鉴权或下载失败发生在替换前，保留已安装技能。开始写入后失败不自动回滚旧版本（`SKILL.md` 与 `.source.json` 会保留至原地覆写以便重试）。SDK 中将 `from_source` 传入 `options["extra"]`（TS 为 `extra`，Go 为 `Extra`）。常见错误：`404 NOT_FOUND`、`400 INVALID_ARGUMENT`（名称不一致、缺少 Git 来源、来源参数冲突）。
**SDK**：Python `client.update_skill(skill_name, data, ...)` · TypeScript `client.updateSkill(name, data, options)` · Go `client.UpdateSkill(ctx, skillName, data, opts)`

### 删除技能

`DELETE /api/v1/skills/{skill_name}` · 权限：`USER / ADMIN`

递归删除解析到的技能包，向持久审计时间线追加 `delete` 事件，并移除关联的 Skill 隐私配置。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `skill_name` | Path | string | 是 | — | 要删除的技能名称 |
| `target_uri` | Query | string | 否 | `null` | 优先查找的 skills 根（与「获取技能详情」共用私有 → 共享回退顺序） |

**请求示例**

```bash
curl -X DELETE "http://localhost:1933/api/v1/skills/old-skill" -H "X-API-Key: your-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "name": "old-skill",
    "uri": "viking://user/alice/skills/old-skill",
    "root_uri": "viking://user/alice/skills/old-skill",
    "owner_user_id": "alice",
    "created_by": "alice",
    "created_at": "2026-04-20T09:00:00Z",
    "updated_by": "alice",
    "updated_at": "2026-04-21T10:15:00Z",
    "current_revision": null,
    "estimated_deleted_count": 4,
    "privacy_deleted": false
  }
}
```

**返回字段**：`name`、`uri`、`root_uri`、最新归属摘要（`current_revision: null`）、可选 `estimated_deleted_count`（提交删除的向量记录数，不代表索引立即不可见）与 `privacy_deleted`。常见错误：`404 NOT_FOUND`、`400 INVALID_ARGUMENT`。
**SDK**：Python `client.delete_skill(skill_name, target_uri=...)` · TypeScript `client.deleteSkill(name, targetUri)` · Go `client.DeleteSkill(ctx, skillName, opts...)`

## 检索、校验与审计

### 搜索技能

`POST /api/v1/skills/find` · 权限：`USER / ADMIN`

在技能包范围内执行语义检索，按完整 `root_uri` 归并命中并以各包最高分排序（范围、层级与权限过滤在归并前生效）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `query` | Body | string | 是 | — | 语义检索文本 |
| `limit` | Body | int | 否 | `10` | 合并作用域后最多返回的不同技能数量 |
| `score_threshold` | Body | float \| `null` | 否 | `null` | 最低相关性分数（省略沿用检索默认值） |
| `level` | Body | int[] \| `null` | 否 | `null` | 允许匹配的层级列表，如 `[0]` 或 `[2]`（省略搜索全部层级） |
| `target_uri` | Body | string \| `null` | 否 | `null` | 检索范围（省略分别检索私有与共享根并合并） |
| `telemetry` | Body | bool \| object | 否 | `false` | 是否返回操作遥测摘要 |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/skills/find \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"query": "search the internet", "limit": 5}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "root_uris": ["viking://user/alice/skills", "viking://agent/skills"],
    "skills": [
      {
        "type": "skill",
        "name": "search-web",
        "uri": "viking://user/alice/skills/search-web/.abstract.md",
        "root_uri": "viking://user/alice/skills/search-web",
        "skill_md_uri": "viking://user/alice/skills/search-web/SKILL.md",
        "description": "Search the web",
        "tags": ["web"],
        "allowed_tools": [],
        "score": 0.87,
        "match_reason": "semantic",
        "level": 0,
        "abstract": "name: search-web\ndescription: Search the web"
      }
    ],
    "total": 1
  }
}
```

**返回字段**：`uri` 与 `level` 指向实际最高分命中（`.abstract.md`、`.overview.md` 或具体文件），`root_uri` 与 `skill_md_uri` 指向技能包根和 `SKILL.md`（区别于 MCP `find(context_type="skill")` 将命中改写为 `SKILL.md`；专用 `skills/find` 不接受 `read_content`）。`total` 为返回数组长度，不同作用域的同名技能保持独立。常见错误：`400 INVALID_ARGUMENT` / `INVALID_URI`。
**SDK**：Python `client.find_skills(query, ...)` · TypeScript `client.findSkills(query, options)` · Go `client.FindSkills(ctx, query, opts)`

### 校验技能

`POST /api/v1/skills/validate` · 权限：`USER / ADMIN`

按 Agent Skills 格式规则校验结构化技能数据或完整 `SKILL.md` 文本，不执行安装也不检查可执行依赖。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `data` | Body | any | 是 | — | 结构化对象或完整 `SKILL.md` 文本（SDK 不会自动上传本地文件路径） |
| `strict` | Body | bool | 否 | `false` | 将名称/目录不一致、名称字符或长度不合规及描述超 1,024 字符的 warning 升级为 error；正文超 500 行仍保持 warning |
| `source_path` | Body | string | 否 | `null` | 可选报告标识（不会从服务端文件系统读取） |
| `skill_dir_name` | Body | string | 否 | `null` | 期望目录名，用于与 `name` 比对 |
| `target_uri` | Body | string | 否 | `null` | 兼容保留，校验阶段不使用 |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/skills/validate \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"data": {"name": "search-web", "description": ""}, "strict": false}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "valid": false,
    "strict": false,
    "name": "search-web",
    "description": "",
    "tags": [],
    "allowed_tools": [],
    "body_lines": 0,
    "errors": [{"rule": "description_required", "message": "description is required", "field": "description"}],
    "warnings": []
  }
}
```

**返回字段**：校验不通过仍返回 HTTP `200` 与 `status: "ok"`、`valid: false`，并在 `errors[]` 与 `warnings[]` 中列出 `{rule, message, field}`。缺少名称/描述或无效 YAML 始终为 error。常见错误：`400 INVALID_ARGUMENT`（未知顶层请求字段）。
**SDK**：Python `client.validate_skill(data, ...)` · TypeScript `client.validateSkill(data, options)` · Go `client.ValidateSkill(ctx, data, opts)`

### 查询技能审计记录

`GET /api/v1/skills/{skill_name}/audit` · 权限：`USER / ADMIN`

读取技能的持久归属记录（`owner_user_id=created_by`，后续更新不覆盖）以及追加式的创建/更新/删除时间线（删除后仍保留）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `skill_name` | Path | string | 是 | — | 技能名称 |
| `target_uri` | Query | string | 否 | `null` | 指定技能根（省略时先查私有根再查共享根） |
| `limit` | Query | int | 否 | `50` | 最多返回的最近事件数（`1`–`1000`） |

**请求示例**

```bash
curl "http://localhost:1933/api/v1/skills/search-web/audit?target_uri=viking://agent/skills&limit=50" \
  -H "X-API-Key: your-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "version": 1,
    "root_uri": "viking://agent/skills/search-web",
    "owner_user_id": "alice",
    "created_by": "alice",
    "created_at": "2026-04-20T09:00:00Z",
    "updated_by": "bob",
    "updated_at": "2026-04-21T10:00:00Z",
    "current_revision": "c1d2e3f4a5b60718293a4b5c6d7e8f90",
    "deleted": false,
    "events": [
      {
        "event_id": "evt_01j9z",
        "operation": "update",
        "actor_user_id": "bob",
        "occurred_at": "2026-04-21T10:00:00Z",
        "before_hash": "9f86d081884c7d659a2feaa0c55ad015",
        "after_hash": "c1d2e3f4a5b60718293a4b5c6d7e8f90",
        "request_id": "req_01j9z"
      }
    ]
  }
}
```

**返回字段**：`events[]` 返回最新 `limit` 条记录，包含 `operation`（`"create"` \| `"update"` \| `"delete"`）、`actor_user_id`、`occurred_at`、`before_hash`、`after_hash`（删除事件为 `null`；哈希不含后台生成的 `.abstract.md`/`.overview.md`）与 `request_id`。常见错误：`400 INVALID_ARGUMENT`（`limit` 超出 `1`–`1000`）、`404 NOT_FOUND`（无审计历史记录）。
**SDK**：仅 HTTP（无 Python / TypeScript / Go 封装）

## 相关文档

- [技能与 Agent 进化指南](../../features/skills.md)
- [检索 API](retrieval.md)
- [内容 API](content.md)
- [文件系统与 WebDAV API](filesystem.md)
- [会话 API](sessions.md)
- [系统状态、任务与可观测 API](system-and-ops.md)
- [MCP 集成](../../agents/mcp.md)
