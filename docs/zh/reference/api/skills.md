---
description: 添加、列出、读取、审计、检索、校验、更新和删除 Agent 技能（Skills）的 HTTP API 与 SDK 参考。
---

# 技能 API

OpenViking 负责存储、索引、检索和管理 Skill 包（任务指令与辅助文件）；激活、工具权限与执行由消费方 Agent 或 Harness 负责。通用内容/文件系统写入和快照恢复不能绕过本 API 修改技能包。

`SKILL.md` 编写规范、输入格式和完整流程见 [技能与 Agent 进化指南](../../guides/features/skills.md)；鉴权、SDK 初始化与标准响应格式见 [HTTP API 与 SDK 约定](overview.md)。

## 作用域与端点总览

技能存放在当前认证用户的私有根 `viking://user/{user_id}/skills/`（个人目录别名 `viking://~/skills/`）或账号共享根 `viking://agent/skills/`。新增目标优先级：请求 `target_uri` → 用户 `add_targets.skill_uri` → 服务端 `user_config_defaults.add_targets.skill_uri` → 用户私有根。不支持无 uid 的 `viking://user/skills/` 及 peer-scoped skill 根。

| 方法 | 路径 | SDK 方法（Py / TS / Go） | 说明 |
| --- | --- | --- | --- |
| `POST` | `/api/v1/skills` | `add_skill` / `addSkill` / `AddSkill` | 安装技能或预览集合（`list_only=true`） |
| `GET` | `/api/v1/skills` | `list_skills` / `listSkills` / `ListSkills` | 列出私有/共享根下已安装技能 |
| `GET` | `/api/v1/skills/{skill_name}` | `get_skill` / `getSkill` / `GetSkill` | 读取分级内容、文件清单、来源或完整性哈希 |
| `GET` | `/api/v1/skills/{skill_name}/audit` | 仅 HTTP | 查询归属人与追加式修改时间线 |
| `POST` | `/api/v1/skills/find` | `find_skills` / `findSkills` / `FindSkills` | 按技能包归并的语义检索 |
| `POST` | `/api/v1/skills/validate` | `validate_skill` / `validateSkill` / `ValidateSkill` | 校验结构化数据或 `SKILL.md` 文本 |
| `PUT` | `/api/v1/skills/{skill_name}` | `update_skill` / `updateSkill` / `UpdateSkill` | 整包替换技能或按 Git 来源刷新 |
| `DELETE` | `/api/v1/skills/{skill_name}` | `delete_skill` / `deleteSkill` / `DeleteSkill` | 递归删除技能包及关联隐私配置 |

## 添加技能

`POST /api/v1/skills`

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `data` | any | - | 内联 `SKILL.md` 文本、结构化字典（`name`、`description`、`content`）、MCP Tool 字典（含 `inputSchema`，自动转换且 `_` → `-`）或 Git / GitHub tree URL；与 `temp_file_id` 二选一 |
| `temp_file_id` | string | - | 通过 `POST /api/v1/resources/temp_upload` 上传本地 `SKILL.md` 或目录 ZIP 得到的 ID（与 `data` 同传时优先消费临时上传） |
| `as_item` | bool | `false` | 首次安装时将 Skill 目录声明为 [Item](retrieval.md#item-search-preview) |
| `target_uri` | string | 按优先级解析 | 目标 skills 根（`viking://~/skills` 或 `viking://agent/skills`）；拒绝 `to`/`parent`/`root_uri` |
| `skills` | string[] | `[]` | 从目录/Git 集合按子目录名筛选技能（`[]` 或 `["*"]` 安装全部） |
| `list_only` | bool | `false` | 仅列出来源中可发现的技能而不安装（需文件/目录/Git 来源，返回 `skills` 与 `total`） |
| `source_metadata` | object | 自动生成 | 写入 `.source.json` 的来源跟踪信息（区别于 frontmatter `metadata`） |
| `wait` | bool | `false` | 等待后台整包摘要与索引完成（返回 `queue_status`） |
| `timeout` | float | `null` | 已废弃：兼容保留并忽略；请在 HTTP 客户端配置超时 |
| `telemetry` | bool \| object | `false` | 是否返回操作遥测摘要 |

契约说明：
- 裸 HTTP 拒绝 `data` 中的宿主机本地路径、拒绝未知字段且不自动解析 `.json` 文件；Python 与 Node.js TypeScript SDK 会自动通过 `temp_upload` 上传本地路径（仅分布式共享临时存储需要 `upload_mode=shared`）。
- 默认执行整包索引（主目录 L0 来自元数据、L1 来自 `SKILL.md`，辅助文件与子目录进入摘要/向量流程；嵌套 `SKILL.md` 视为附件；老版本升级需用 `semantic_and_vectors` 重建补齐缺失摘要）。
- `SKILL.md` frontmatter 使用连字符 **`allowed-tools`**，API 摘要返回 **`allowed_tools`**（`[]` 无法区分未声明与显式空列表，执行前应读取完整 `SKILL.md`）。
- 单个安装默认返回 `task_id`，轮询 [后台任务 API](system-and-ops.md) 至 `completed`；多技能安装返回非原子的 `installed[]`。SDK 参数嵌套：Python 将 `target_uri`/`telemetry` 放入 `options`，将 `skills`/`list_only`/`source_metadata`/`from_source` 放入 `options["extra"]`（TS 为 `targetUri`/`extra`，Go 为 `TargetURI`/`Extra`）。

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/skills \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"data": {"name": "search-web", "description": "Search the web", "content": "# search-web\n\nSearch current web sources."}}'

# 通过 temp_upload 上传本地文件或目录 ZIP
TEMP_FILE_ID=$(curl -s -X POST http://localhost:1933/api/v1/resources/temp_upload \
  -H "X-API-Key: your-key" -F "file=@./skills/my-skill/SKILL.md" | jq -r '.result.temp_file_id')
curl -X POST http://localhost:1933/api/v1/skills \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" -d "{\"temp_file_id\": \"$TEMP_FILE_ID\"}"
```

**Python SDK**

```python
result = client.add_skill(data="./skills/search-web/", options={"target_uri": "viking://~/skills"})
task = client.get_task(result["task_id"])
```

**TypeScript SDK**

```typescript
const result = await client.addSkill("./skills/search-web", { targetUri: "viking://~/skills" });
```

**Go SDK**

```go
result, err := client.AddSkill(ctx, "./skills/search-web/", &openviking.AddSkillOptions{TargetURI: "viking://~/skills"})
```

**响应**

```json
{
  "status": "ok",
  "result": {"status": "success", "root_uri": "viking://user/alice/skills/search-web", "uri": "viking://user/alice/skills/search-web", "name": "search-web", "auxiliary_files": 2, "task_id": "uuid-xxx"}
}
```

## 列出、读取与审计技能

- `GET /api/v1/skills`：查询参数 `node_limit`（`1000`）与可选 `target_uri`。省略 `target_uri` 时合并私有与共享根（返回 `root_uris[]`，同名技能以 `root_uri` 区分）。每项附带归属与变更摘要（`owner_user_id`、`created_by`/`created_at`、`updated_by`/`updated_at`、`current_revision`，旧技能无记录时为 `null`）。
- `GET /api/v1/skills/{skill_name}`：读取技能元数据及可选分级正文、文件清单、来源或完整性哈希。查找顺序：先 `target_uri`（若指定），再私有根，再共享根（读/改/删共用该回退逻辑，同名技能请核对返回 `root_uri`）。
- `GET /api/v1/skills/{skill_name}/audit`（仅 HTTP）：返回归属信息（`owner_user_id=created_by`，后续更新不覆盖）与追加式事件 `{actor_user_id, occurred_at, operation, before_hash, after_hash, request_id}`（删除后仍保留且 `after_hash=null`；哈希不含后台生成的 L0/L1 摘要）。支持可选 `target_uri` 与 `limit`（`1`–`1000`，默认 `50`）。

`GET /api/v1/skills/{skill_name}` 查询参数：

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `target_uri` | 未指定 | 优先查找的 skills 根（未命中时回退至私有与共享根） |
| `level` | 未指定 | `0` abstract、`1` overview、`2` `SKILL.md`；省略返回全部三层 |
| `include_content` | 未指定 | `true` 返回 `content` 与 `content_sha256`；`false` 在省略 `level` 时隐藏正文（`level=2` 始终返回正文） |
| `include_files` | `true` | 文件与目录清单（`name`、`path`、`uri`、`is_dir`、`kind`：`definition`\|`summary`\|`auxiliary`\|`directory`） |
| `include_integrity` | `false` | 树锁内一致性快照（需配合 `include_files=true`）：附带 `revision`、`files[].size`、`files[].sha256`（不含 `.source.json`）。上限：512 条目、单文件 16 MiB、总计 64 MiB、并发 8（超限返回 `RESOURCE_EXHAUSTED`）。仅 HTTP 与 Python SDK 暴露。 |
| `include_source` | `false` | 返回 `.source.json` 来源信息（无记录时 `source.tracked=false`） |

**HTTP API**

```bash
curl "http://localhost:1933/api/v1/skills?node_limit=1000" -H "X-API-Key: your-key"
curl "http://localhost:1933/api/v1/skills/search-web?include_content=true&include_files=true&include_integrity=true" -H "X-API-Key: your-key"
curl "http://localhost:1933/api/v1/skills/search-web/audit?target_uri=viking://agent/skills&limit=50" -H "X-API-Key: your-key"
```

## 搜索技能

`POST /api/v1/skills/find` 按完整 `root_uri` 归并语义命中，并以各包最高得分排序（`total` 为返回数组长度；不同作用域同名技能分别保留；范围、层级与权限过滤在归并前生效）。

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `query` | string | 必填 | 检索文本 |
| `limit` | int | `10` | 最多返回的不同技能数量 |
| `score_threshold` | float \| `null` | `null` | 最低分数阈值（省略沿用底层默认值） |
| `level` | int[] \| `null` | `null` | 参与匹配的层级列表，如 `[0]` 或 `[2]`（省略不限层级） |
| `target_uri` | string \| `null` | `null` | 检索范围（省略分别检索私有与共享根） |
| `telemetry` | bool \| object | `false` | 是否返回操作遥测摘要 |

`uri` 与 `level` 指向实际最高分命中（`.abstract.md`、`.overview.md` 或具体文件），`root_uri` 与 `skill_md_uri` 指向包根和 `SKILL.md`。不同于 MCP `find(context_type="skill")` 将命中改写为 `SKILL.md`，专用 `skills/find` 保留实际命中 URI 且不接受 `read_content`。

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/skills/find \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" -d '{"query": "search the internet", "limit": 5}'
```

**Python SDK**

```python
results = client.find_skills(query="search the internet", limit=5)
```

**TypeScript SDK**

```typescript
const results = await client.findSkills("search the internet", { limit: 5 });
```

**Go SDK**

```go
results, err := client.FindSkills(ctx, "search the internet", &openviking.FindSkillsOptions{Limit: 5})
```

**响应**

```json
{
  "status": "ok",
  "result": {
    "root_uris": ["viking://user/default/skills", "viking://agent/skills"],
    "skills": [{"type": "skill", "name": "search-web", "uri": "viking://user/default/skills/search-web/.abstract.md", "root_uri": "viking://user/default/skills/search-web", "skill_md_uri": "viking://user/default/skills/search-web/SKILL.md", "description": "Search the web", "tags": [], "allowed_tools": [], "score": 0.87, "match_reason": "semantic", "level": 0}],
    "total": 1
  }
}
```

## 校验、更新与删除技能

- `POST /api/v1/skills/validate`：请求体含必填 `data`（结构化字典或完整 `SKILL.md` 文本；SDK 不自动上传路径）及可选 `strict`（`false`）、`source_path`、`skill_dir_name`、`target_uri`（接受但当前未使用）。缺少名称/描述或无效 YAML 为 error；名称/目录不一致、名称字符/长度不合规及描述超 1024 字符在普通模式为 warning、`strict=true` 升级为 error；正文超 500 行保持 warning。不通过时仍返回 `status: "ok"` 与 `valid: false`、`errors[]`、`warnings[]`。
- `PUT /api/v1/skills/{skill_name}`：整包替换（新名称须与 `skill_name` 一致，非重命名/局部 patch，须提交所有保留辅助文件）。传 `data` 或 `temp_file_id`，**或**传 `from_source: true`（不可与 `data`/`temp_file_id` 同用，按已记录 Git 仓库/ref/子目录拉取），另支持 `target_uri`、`source_metadata`、`wait`（`false`）、已废弃 `timeout` 与 `telemetry`（`false`）。开始写入后失败不回滚旧版本。响应与添加接口相同并附 `"action": "update"`。
- `DELETE /api/v1/skills/{skill_name}`：可选查询参数 `target_uri`（回退同读取），递归删除技能包并处理隐私配置。返回 `name`、`uri`、`root_uri`、`estimated_deleted_count`（提交删除的向量记录数）与 `privacy_deleted`。

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/skills/validate \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" -d '{"data": {"name": "search-web", "description": ""}, "strict": false}'

curl -X PUT http://localhost:1933/api/v1/skills/search-web \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"data": {"name": "search-web", "description": "Search the web", "content": "# search-web\n\nUpdated."}}'

curl -X PUT http://localhost:1933/api/v1/skills/search-web \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" -d '{"from_source": true, "wait": true}'

curl -X DELETE "http://localhost:1933/api/v1/skills/old-skill" -H "X-API-Key: your-key"
```

**响应**（`validate` 不通过 / `delete`）

```json
{
  "status": "ok",
  "result": {"valid": false, "strict": false, "name": "search-web", "description": "", "tags": [], "allowed_tools": [], "body_lines": 0, "errors": [{"rule": "description_required", "message": "description is required", "field": "description"}], "warnings": []}
}
```

## 错误码

同步失败返回标准非 2xx 错误响应（`INVALID_ARGUMENT` / `INVALID_URI`、`NOT_FOUND`、`PROCESSING_ERROR`、完整性清单超限返回 `RESOURCE_EXHAUSTED`）。`wait=false` 时需轮询 `task_id` 确认后台任务结果。

## 相关文档

- [技能与 Agent 进化指南](../../guides/features/skills.md)
- [检索 API](retrieval.md)
- [资源与内容 API](content.md)
- [文件系统与 WebDAV API](filesystem.md)
- [会话 API](sessions.md)
- [后台任务 API](system-and-ops.md)
- [MCP 集成](../../guides/agents/mcp.md)
