# 技能

OpenViking 负责存储、索引、检索和管理技能包（任务指令与配套资源）；激活、工具权限与执行由消费方 Agent 或 Harness 负责。通用内容/文件系统写入和快照恢复不能绕过本 API 修改技能包。所有 JSON 响应均遵循 [SDK、HTTP 与 CLI 约定](01-overview.md)。

## 端点总览

| 方法 | 路径 | 权限 | 说明 |
|------|------|------|------|
| `POST` | `/api/v1/skills` | `USER / ADMIN` | 安装技能或预览集合（`list_only=true`） |
| `GET` | `/api/v1/skills` | `USER / ADMIN` | 列出私有与共享根下的已安装技能 |
| `GET` | `/api/v1/skills/{skill_name}` | `USER / ADMIN` | 读取 L0/L1/L2 内容、文件清单、来源或完整性哈希 |
| `PUT` | `/api/v1/skills/{skill_name}` | `USER / ADMIN` | 整包替换技能或从已记录 Git 来源刷新 |
| `DELETE` | `/api/v1/skills/{skill_name}` | `USER / ADMIN` | 递归删除技能包及关联隐私配置 |
| `POST` | `/api/v1/skills/find` | `USER / ADMIN` | 按技能包归并的语义检索 |
| `POST` | `/api/v1/skills/validate` | `USER / ADMIN` | 校验结构化技能数据或 `SKILL.md` 文本 |
| `GET` | `/api/v1/skills/{skill_name}/audit` | `USER / ADMIN` | 查询持久化归属人与追加式修改时间线 |

## 存储、处理与格式

- **根目录与目标优先级**：技能支持当前用户的私有根 `viking://user/{user_id}/skills/`（个人目录别名（~）`viking://~/skills/` 始终按认证身份展开为私有根，不受默认新增目标影响）以及账号内共享根 `viking://agent/skills/`。新增目标优先级：请求 `target_uri` → 用户 `add_targets.skill_uri` → 服务端 `user_config_defaults.add_targets.skill_uri` → 当前用户私有根。不支持无 uid 的 `viking://user/skills/` 及 peer-scoped skill 根（actor peer 过滤仅作用于 peer 记忆/资源）。
- **包结构与整包索引**：每个技能包 `<root>/<skill-name>/` 包含 `.abstract.md`（L0 来自元数据）、`.overview.md`（L1 来自 `SKILL.md`）、`SKILL.md`（L2）及辅助文件/子目录。新增 Skill 默认处理整个包：子目录沿用资源目录摘要，目录 L0/L1 与支持的 L2 文件均建立索引，嵌套 `SKILL.md` 视为普通附件，辅助文件受隐藏文件过滤、长度上限与媒体配置约束（图片使用图片/文本输入，音视频使用文本摘要与文件名回退）。`wait=true` 等待整个包完成。升级不自动重建旧 Skill——请使用 `semantic_and_vectors` 重建补齐摘要（仅重建向量不会生成缺失摘要）。
- **`SKILL.md` Frontmatter**：必填 `name`（非空、≤64 个 ASCII 字母/数字/`_`/`-`，建议 kebab-case）与 `description`。可选 `allowed-tools`（空格分隔的工具声明或字符串列表，括号内可含空格）、`tags`（`List[str]`）和 `metadata`（原样保留扩展字段如 `metadata.vikingbot.requires`，OpenViking 不自动安装依赖）。`SKILL.md` 中须使用连字符 `allowed-tools`，解析后的结构化数据与 API 摘要暴露 `allowed_tools`（`allowed_tools: []` 无法区分未声明与显式为空，执行前应读取完整 `SKILL.md`）。
- **MCP Tool 自动转换**：包含 `inputSchema` 的字典会自动转换为 Skill Markdown（名称中 `_` 替换为 `-`，不转换 camelCase；从 `inputSchema.properties` 与 `required` 生成 `## Parameters`）。该转换仅生成技能文档，不会连接 MCP Server 或注册可执行工具。

## 技能包管理

### 添加技能 {#add-skill}

`POST /api/v1/skills` · 权限：`USER / ADMIN`

安装一个或多个 Skill 包（`list_only=true` 时仅预览可发现技能），并排队执行整包摘要与索引。拒绝未知请求体字段和宿主机本地路径；本地 `.json` 文件不会自动解码。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `data` | Body | `any` | 条件必填 | `null` | 内联 `SKILL.md` 文本、结构化对象（`name`、`description`、`content`）、MCP Tool 对象（含 `inputSchema`）或 Git / GitHub tree URL；与 `temp_file_id` 二选一 |
| `temp_file_id` | Body | `string` | 条件必填 | `null` | 通过 `POST /api/v1/resources/temp_upload` 上传本地 `SKILL.md` 或目录 ZIP 得到的 ID（与 `data` 同传时优先消费临时上传） |
| `target_uri` | Body | `string` | 否 | 按优先级解析 | 目标 skills 根（`viking://~/skills` 或 `viking://agent/skills`）；不接受 `to`/`parent`/`root_uri` |
| `skills` | Body | `string[]` | 否 | `[]` | 从目录/Git 集合按目录名选择要安装的 Skill（`[]` 或 `["*"]` 全选；按目录名而非 frontmatter 名称匹配） |
| `as_item` | Body | `boolean` | 否 | `false` | 首次安装时将 Skill 目录声明为 [Item](06-retrieval.md#item-search-preview) |
| `list_only` | Body | `boolean` | 否 | `false` | 仅预览文件、目录或 Git 来源中可发现的技能而不安装（不支持内联字典） |
| `source_metadata` | Body | `object` | 否 | 自动生成 | 保存在 `.source.json` 中的来源跟踪信息（区别于 frontmatter `metadata`） |
| `wait` | Body | `boolean` | 否 | `false` | 等待整包队列处理完成并返回 `queue_status` |
| `timeout` | Body | `number` | 否 | `null` | 已废弃：兼容保留并忽略；HTTP 超时请在客户端配置 |
| `telemetry` | Body | `boolean \| object` | 否 | `false` | 返回操作遥测摘要 |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/skills \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"data":{"name":"search-web","description":"Search the web for current information","content":"# search-web\n\nSearch current web sources."},"target_uri":"viking://~/skills"}'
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

**返回字段**：单 Skill 安装返回 `status`、`root_uri`（同 `uri`）、`name`、`auxiliary_files` 与 `task_id`（通过[任务 API](17-tasks.md) 轮询至 `completed`），`wait=true` 时返回 `queue_status`（`Semantic`/`Embedding` 计数与 `errors`）。多 Skill 安装返回非原子 `installed[]`（每项带独立任务信息）；`list_only=true` 返回 `skills[]` 与 `total`。Python/Node.js SDK 与 `ov` CLI 会通过 `temp_upload` 自动上传本地路径（仅在需要分布式共享临时存储时设 `upload_mode=shared`：Python `ovcli.conf` 设 `upload.mode = "shared"`，Rust `ov` 设 `OPENVIKING_UPLOAD_MODE=shared`）；MCP `add_skill` 传本地路径时返回绑定 `target_uri`、`skills`、`list_only` 的一次性签名 `temp_upload` URL。错误：`400 INVALID_ARGUMENT` / `INVALID_URI`、`500 PROCESSING_ERROR`。

**SDK**：Python `client.add_skill(data, wait=False, options={"target_uri", "telemetry", "extra": {"skills", "list_only", "source_metadata"}})` · TypeScript `client.addSkill(source, { wait, targetUri, telemetry, extra })`（本地路径自动上传仅支持 Node.js） · Go `client.AddSkill(ctx, data, &openviking.AddSkillOptions{Wait, TargetURI, Telemetry, Extra})`

### 列出技能 {#list-skills}

`GET /api/v1/skills` · 权限：`USER / ADMIN`

列出指定 `target_uri` 下的已安装技能；省略时合并私有根与账号共享根，且不对同名 Skill 去重（以 `root_uri` 区分）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `node_limit` | Query | `integer` | 否 | `1000` | 每个技能根最多扫描的目录条目数（`<= 0` 使用 `1000`） |
| `target_uri` | Query | `string` | 否 | `null` | 限定列出的技能根（省略时合并私有与共享根） |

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
        "description": "Search the web for current information",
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

**返回字段**：省略 `target_uri` 返回 `root_uris[]`，指定时返回单个 `root_uri`，另含 `skills[]` 与 `total`。旧 Skill 没有历史记录时，归属与变更字段（`owner_user_id`、`created_by`/`created_at`、`updated_by`/`updated_at`、`current_revision`）为 `null`。错误：`400 INVALID_URI` / `INVALID_ARGUMENT`。

**SDK**：Python `client.list_skills(node_limit=1000, target_uri=None)` · TypeScript `client.listSkills({ nodeLimit, targetUri })` · Go `client.ListSkills(ctx, &openviking.ListSkillsOptions{NodeLimit, TargetURI})`

### 读取技能 {#get-skill}

`GET /api/v1/skills/{skill_name}` · 权限：`USER / ADMIN`

读取单个技能的元数据、可选 L0/L1/L2 文本、递归文件清单、来源信息、树锁保护的完整性哈希及完整修改 `history`。查找先试 `target_uri`（支持 `viking://system/compile/example-skills`），未命中回退到私有根再查共享根——管理同名 Skill 时请核对返回的 `root_uri`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `skill_name` | Path | `string` | 是 | — | 技能名称 |
| `target_uri` | Query | `string` | 否 | `null` | 优先查找的技能根（未命中回退到私有/共享根） |
| `level` | Query | `integer` | 否 | `null` | `0` 摘要、`1` 概览、`2` `SKILL.md`；省略返回全部三层 |
| `include_content` | Query | `boolean` | 否 | `null` | `true` 返回 `content` 与 `content_sha256`；省略 `level` 时设 `false` 可关闭正文（`level=2` 始终返回正文） |
| `include_files` | Query | `boolean` | 否 | `true` | 返回递归文件与目录清单（默认不含哈希） |
| `include_integrity` | Query | `boolean` | 否 | `false` | 树锁快照（需配合 `include_files=true`）：附带 `revision`、`files[].size`、`files[].sha256`、`visible_content_sha256`、`stored_content_sha256`（不含 `.source.json`）。上限：**512 条目（含目录）、单文件 16 MiB、总字节 64 MiB、并发 8**。仅 HTTP 与 Python SDK 支持 |
| `include_source` | Query | `boolean` | 否 | `false` | 返回 `.source.json` 来源跟踪（无记录时 `source.tracked=false`） |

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
    "description": "Search the web for current information",
    "tags": ["web"],
    "allowed_tools": [],
    "abstract": "name: search-web\ndescription: Search the web for current information",
    "overview": "# search-web\n\nSearch current web sources.",
    "content": "---\nname: search-web\ndescription: Search the web for current information\n---\n\n# search-web",
    "content_sha256": "e3b0c44298fc1c149afbf4c8996fb924",
    "revision": "a4f8b92c71d0e5c1f32ab89014cdef01",
    "files": [
      {"name": "SKILL.md", "uri": "viking://user/alice/skills/search-web/SKILL.md", "path": "SKILL.md", "is_dir": false, "kind": "definition", "size": 98, "sha256": "e3b0c44298fc1c149afbf4c8996fb924"}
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

**返回字段**：只要返回 `content` 就包含 `content_sha256`（不要求开启完整性模式）；`revision` 由排序后的清单（`path`、`is_dir`、`size`、`sha256`）哈希得到（非 Git commit 或 `metadata.version`）；`files[].kind` 取 `"definition"`、`"summary"`、`"auxiliary"` 或 `"directory"`。完整性快照在单次树锁中读取，但后续下载文件仍可能遇到更新，消费方应校验文件哈希并复查 `revision`。错误：`400 INVALID_ARGUMENT`、`404 NOT_FOUND`、`429 RESOURCE_EXHAUSTED`（完整性清单超限）。

**SDK**：Python `client.get_skill(skill_name, include_content=None, include_files=True, include_source=False, level=None, target_uri=None, include_integrity=False)` · TypeScript `client.getSkill(name, { includeContent, includeFiles, includeSource, level, targetUri })` · Go `client.GetSkill(ctx, skillName, &openviking.GetSkillOptions{IncludeContent, IncludeFiles, IncludeSource, Level, TargetURI})`

### 更新技能 {#update-skill}

`PUT /api/v1/skills/{skill_name}` · 权限：`USER / ADMIN`

原位整包替换已有技能（不是重命名或局部 patch：新内容 `name` 须与 `skill_name` 一致，并随包提交需保留的全部辅助文件），或按已记录的 Git 来源刷新（`from_source=true`）。先解析校验再直接替换，不创建整包备份；清理旧资产时保留 `SKILL.md` 与 `.source.json` 直至原位覆盖，便于失败重试。等待期间失败或取消会中止后台任务并等待已启动写入退出，不会回滚到旧版本。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `skill_name` | Path | `string` | 是 | — | 已有技能名称（须与替换内容 `name` 一致） |
| `data` | Body | `any` | 条件必填 | `null` | 替换用的 `SKILL.md`、结构化/MCP 对象或 Git URL；`data`/`temp_file_id`/`from_source=true` 三选一 |
| `temp_file_id` | Body | `string` | 条件必填 | `null` | 通过 `POST /api/v1/resources/temp_upload` 获得的替换包上传 ID |
| `from_source` | Body | `boolean` | 条件必填 | `false` | 按已记录的 Git 仓库、ref 与子目录重新拉取；不能与 `data`/`temp_file_id` 同用 |
| `target_uri` | Body | `string` | 否 | `null` | 优先查找的技能根（回退规则同读取） |
| `source_metadata` | Body | `object` | 否 | 自动生成 | 更新后的 `.source.json` 来源信息 |
| `wait` | Body | `boolean` | 否 | `false` | 是否等待后台处理完成 |
| `timeout` | Body | `number` | 否 | `null` | 已废弃：兼容保留并忽略 |
| `telemetry` | Body | `boolean \| object` | 否 | `false` | 返回操作遥测摘要 |

**请求示例**

```bash
curl -X PUT http://localhost:1933/api/v1/skills/search-web \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"from_source":true,"wait":true}'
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
    "auxiliary_files": 2,
    "task_id": "tsk_01j9y"
  }
}
```

**返回字段**：与[添加技能](#add-skill) 相同，另附 `"action": "update"` 及可选 `warnings[]`。错误：`400 INVALID_ARGUMENT`（名称不一致、参数冲突、无已记录 Git 来源）、`404 NOT_FOUND`、`500 PROCESSING_ERROR`。

**SDK**：Python `client.update_skill(skill_name, data, wait=False, options={"target_uri", "telemetry", "extra": {"from_source", "source_metadata"}})` · TypeScript `client.updateSkill(name, source, { wait, sourceMetadata, targetUri, telemetry, extra })` · Go `client.UpdateSkill(ctx, skillName, data, &openviking.UpdateSkillOptions{Wait, SourceMetadata, TargetURI, Telemetry, Extra})`

### 删除技能 {#delete-skill}

`DELETE /api/v1/skills/{skill_name}` · 权限：`USER / ADMIN`

递归删除解析到的技能包（目标回退规则同读取），清理关联的技能隐私配置，并在审计历史中追加删除记录（`after_hash=null`）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `skill_name` | Path | `string` | 是 | — | 待删除的技能名称 |
| `target_uri` | Query | `string` | 否 | `null` | 优先查找的技能根（未命中回退到私有/共享根） |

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
    "uri": "viking://user/default/skills/old-skill",
    "root_uri": "viking://user/default/skills/old-skill",
    "estimated_deleted_count": 4,
    "privacy_deleted": false
  }
}
```

**返回字段**：`name`、`uri`、`root_uri`、`estimated_deleted_count`（已提交删除的向量记录数，非物理文件数；最终可见）、`privacy_deleted` 以及归属摘要字段。错误：`400 INVALID_ARGUMENT`、`404 NOT_FOUND`。

**SDK**：Python `client.delete_skill(skill_name, target_uri=None)` · TypeScript `client.deleteSkill(name, targetUri)` · Go `client.DeleteSkill(ctx, skillName, &openviking.DeleteSkillOptions{TargetURI})`

## 检索、校验与审计

### 搜索技能 {#find-skills}

`POST /api/v1/skills/find` · 权限：`USER / ADMIN`

按完整 Skill 根 URI 归并包内命中的语义搜索，按每个包的最高最终得分排序（范围、层级与权限过滤在归并前生效，且 Skill 根目录必须可访问）。私有与共享空间的同名 Skill 分别保留。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `query` | Body | `string` | 是 | — | 检索文本 |
| `limit` | Body | `integer` | 否 | `10` | 合并私有与共享范围后最多返回的不同 Skill 数 |
| `score_threshold` | Body | `number` | 否 | `null` | 最低分数；省略时使用底层检索默认值 |
| `level` | Body | `integer[]` | 否 | `null` | 允许匹配的层级列表（如 `[0]`、`[2]`）；省略时不限层级（区别于读取接口的单整数 `level`） |
| `target_uri` | Body | `string` | 否 | `null` | 限定检索范围；省略时分别检索私有根与共享根后合并 |
| `telemetry` | Body | `boolean \| object` | 否 | `false` | 返回操作遥测摘要 |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/skills/find \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"query":"search the internet","limit":5}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "root_uris": ["viking://user/default/skills", "viking://agent/skills"],
    "skills": [
      {
        "type": "skill",
        "name": "search-web",
        "uri": "viking://user/default/skills/search-web/.abstract.md",
        "root_uri": "viking://user/default/skills/search-web",
        "skill_md_uri": "viking://user/default/skills/search-web/SKILL.md",
        "description": "Search the web for current information",
        "tags": [],
        "allowed_tools": [],
        "score": 0.87,
        "match_reason": "semantic",
        "level": 0
      }
    ],
    "total": 1
  }
}
```

**返回字段**：`uri` 与 `level` 为实际最高得分命中（L0 指向 `.abstract.md`，L1 指向 `.overview.md`，L2 指向具体文件；`level=[2]` 仅匹配文件），`score`/`abstract` 取自该命中，`root_uri`/`skill_md_uri` 指向技能包，`name`/`description`/`tags`/`allowed_tools` 读自技能根目录；`total` 为本次返回数组长度。对比：MCP `find(context_type="skill")` 会把每条 Skill 命中改写为 `<包根>/SKILL.md`（故 `read_content=true` 读取 `SKILL.md`；本接口不支持 `read_content`）；REST 通用 `find`/`search` 返回单条命中（纯过滤 `find` 保留索引记录 URI 且 `score=0`）；MCP `search` 仅在渲染答案时按包合并。错误：`400 INVALID_ARGUMENT` / `INVALID_URI`。

**SDK**：Python `client.find_skills(query, limit=10, score_threshold=None, level=None, telemetry=False, target_uri=None)` · TypeScript `client.findSkills(query, { limit, scoreThreshold, level, telemetry, targetUri })` · Go `client.FindSkills(ctx, query, &openviking.FindSkillsOptions{Limit, ScoreThreshold, Level, Telemetry, TargetURI})`

### 校验技能 {#validate-skill}

`POST /api/v1/skills/validate` · 权限：`USER / ADMIN`

按 Agent Skills 规范校验结构化技能数据或完整 `SKILL.md` 文本；不安装文件，也不检查工具是否已注册或依赖是否可执行。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `data` | Body | `any` | 是 | — | 结构化技能对象或完整 `SKILL.md` 文本（SDK 不自动上传本地路径） |
| `strict` | Body | `boolean` | 否 | `false` | 将 warnings（目录/名称不一致、名称长度/字符不合规、描述超 1024 字符）升级为 errors；正文超 500 行仍为 warning |
| `source_path` | Body | `string` | 否 | `null` | 仅作报告信息，不会让服务端读取本地文件 |
| `skill_dir_name` | Body | `string` | 否 | `null` | 用于与 `name` 核对的预期目录名 |
| `target_uri` | Body | `string` | 否 | `null` | 兼容保留，当前不参与校验 |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/skills/validate \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"data":{"name":"search-web","description":""},"strict":false}'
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

**返回字段**：校验不通过时仍返回 HTTP `200` `status: "ok"` 且 `valid: false`，同时返回规范化元数据、`body_lines`、`errors[]` 和 `warnings[]`。缺少名称/描述或无效 YAML 始终为 error。错误：`400 INVALID_ARGUMENT`（未知请求体字段）。

**SDK**：Python `client.validate_skill(data, strict=False, source_path=None, skill_dir_name=None, target_uri=None)` · TypeScript `client.validateSkill(data, { strict, sourcePath, skillDirName, targetUri })` · Go `client.ValidateSkill(ctx, data, &openviking.ValidateSkillOptions{Strict, SourcePath, SkillDirName, TargetURI})`

### 查询技能审计时间线 {#skill-audit}

`GET /api/v1/skills/{skill_name}/audit` · 权限：`USER / ADMIN`

读取技能的持久化归属记录（`owner_user_id=created_by`，后续更新不覆盖）以及追加式 create/update/delete 时间线（含已删除技能）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `skill_name` | Path | `string` | 是 | — | 技能名称 |
| `target_uri` | Query | `string` | 否 | `null` | 指定技能根（省略时先查私有根再查共享根） |
| `limit` | Query | `integer` | 否 | `50` | 最多返回的最近事件条数（`1`–`1000`） |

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

**返回字段**：`events[]` 返回最近 `limit` 条事件（`operation`：`"create"` \| `"update"` \| `"delete"`、`actor_user_id`、`occurred_at`、`before_hash`、`after_hash`——删除时为 `null`，内容哈希不含后台生成的 `.abstract.md`/`.overview.md`——以及 `request_id`）。错误：`400 INVALID_ARGUMENT`（`limit` 超出 `1`–`1000`）、`404 NOT_FOUND`。

**SDK**：仅支持 HTTP（暂无 Python、TypeScript 或 Go 封装）

## 相关文档

- [资源管理](02-resources.md) — 临时上传与资源管理
- [文件系统](03-filesystem.md) — 文件与目录操作
- [检索](06-retrieval.md) — 通用语义搜索与 Item Search
- [会话](05-sessions.md) — 跟踪技能使用情况
- [任务](17-tasks.md) — 轮询异步导入与更新任务
- [上下文类型](../concepts/02-context-types.md) — 技能概念
- [MCP 集成](../guides/06-mcp-integration.md) — MCP `add_skill` 与 `find` 行为
- [VikingBot Skills](https://github.com/volcengine/OpenViking/blob/main/bot/docs/zh/concepts/06-skills.md) — 本地/远程 Skill 的激活、metadata 与执行
