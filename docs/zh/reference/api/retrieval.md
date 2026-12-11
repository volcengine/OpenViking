---
description: 语义查找（find）、会话感知与上下文组装检索（search）、Item Search、正则 grep 及 glob 文件匹配的 HTTP 与 SDK 接口参考。
---

# 检索 API

提供语义向量检索、BM25 关键词检索、按预算组装上下文、Item 聚合检索、正则行匹配和通配符路径匹配接口。调优方法与渐进式读取流程见[检索与召回指南](../../guides/features/retrieval.md)。

## 接口与模式总览

| 方法 | 路径 | 说明 | 重排序（Rerank） |
|---|---|---|---|
| `POST` | `/api/v1/search/find` | 直接向量 / 图片 / 纯过滤检索（QUICK，无会话） | 从不执行（仅用向量分） |
| `POST` | `/api/v1/search/search` | 会话感知 `mode="list"`（语义 / BM25 关键词）或 `mode="context"` 组装 | `list`：配置 reranker 时用于文本查询；`context`：仅在开启 `retrieval.apply_rerank_to_context` 时执行 |
| `POST` | `/api/v1/search/grep` | 基于 Rust `regex` 的逐行内容搜索，支持 `strict` 直扫 | 不适用 |
| `POST` | `/api/v1/search/glob` | 通配符路径匹配（`*`、`**`、`?`、`[]`） | 不适用 |

- **分数阈值**：`score_threshold` 指定最低返回分数；省略时，重排序路径默认使用 `rerank.threshold`（`0.1`），纯向量路径（`find` 或重排失败回退）默认为 `0`。`score` 尺度取决于底层向量度量与后处理，见[系统与运维 API](system-and-ops.md)。
- **目标解析**：`target_uri` 为空时，非 ROOT 调用默认搜索当前用户根 `viking://user/{user}` 与共享 `viking://resources`。个人目录别名须写为 `viking://~/memories`、`viking://~/resources`、`viking://~/skills`（服务端会按身份展开为规范路径；无 uid 的 `viking://user/memories` 会被拒绝）。按单 peer 过滤集合请传请求头 `X-OpenViking-Actor-Peer: <peer_id>`（或 SDK `actor_peer_id`），见[多租户与访问控制](../../concepts/multi-tenant-and-access.md)。
- **图片检索**：多模态 embedding 模型接受 `image_url`（`data:image/...;base64,...`、`http(s)://` 或 `viking://` URI），默认检索 L2 叶子节点；纯文本模型会拒绝图片输入。
- **事件时间衰减**：作用于语义 `find` 与 `search`（`list`/`context`）中带 `memory_type=events` 标签的命中。`events_time_decay_protection` 取 `null`（关闭）、`"0"`（立即衰减）或 `"Xm"`/`"Xh"`/`"Xd"`（保护期内保持原分，之后基于已索引 `updated_at` 指数衰减）。衰减在向量引擎召回阶段、模型重排前完成；`list` 响应额外返回召回阶段的 `origin_score` 和 `time_score`。

## 语义查找（`find`）

`POST /api/v1/search/find` 执行单次全局向量检索，不调用会话意图分析或重排序；支持文本、图片及纯过滤查询。

| 字段 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `query` | string | 否 | `""` | 查询文本；图片查询或纯过滤查询可省略 |
| `image_url` | string \| string[] | 否 | `null` | 图片 URI（支持 `data:image/...`、`http(s)://`、`viking://`）；需多模态 embedding |
| `target_uri` | string \| string[] | 否 | `""` | 限制检索范围的 URI 前缀 |
| `context_type` | string \| string[] | 否 | `null` | 限定 `memory`、`resource` 和/或 `skill` |
| `tags` | string[] | 否 | `null` | 严格 `k=v` 检索标签，多项按 AND 组合 |
| `limit` / `node_limit` | int | 否 | `10` | 最大返回条数（`node_limit` 覆盖 `limit`） |
| `score_threshold` | float | 否 | `null` | 最低相关性分数阈值 |
| `filter` | object | 否 | `null` | 元数据过滤条件 |
| `since` / `until` | string | 否 | `null` | 时间下界/上界（支持 `2h`、`30m`、ISO 8601、`YYYY-MM-DD`；无时区按 UTC 解析） |
| `time_field` | string | 否 | `"updated_at"` | `since`/`until` 对应字段：`updated_at` 或 `created_at` |
| `level` | int \| string \| int[] | 否 | `null` | 限定层级：`0`（L0）、`1`（L1）、`2`（L2）或 `"0,1,2"` |
| `search_as_item` | bool | 否 | `false` | 开启 [Item Search](#item-search-preview) |
| `args` | object | 否 | `null` | Item 聚合选项，如 `{"aggregation":"sum"}`（默认 `max`） |
| `events_time_decay_protection` | string \| null | 否 | `null` | 事件时间衰减保护期（`null`、`"0"`、`"7d"` 等） |
| `include_provenance` | bool | 否 | `false` | 附带 provenance / query-plan 信息 |
| `read_content` | bool | 否 | `false` | 按可见内容语义内联读取每条命中的完整正文为 `content`（请用 `limit` 控制大小） |
| `telemetry` | bool \| object | 否 | `false` | 在响应中附带遥测数据 |

如需在不重新生成向量的前提下清理历史非法标签，可调用 `POST /api/v1/content/set_tags`，传 `{"uri": "<uri>", "tags": [], "mode": "append"}`（目录子树加 `"recursive": true`）。

**HTTP API**
```bash
curl -X POST http://localhost:1933/api/v1/search/find \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"query":"how to authenticate users","target_uri":"viking://resources","tags":["env=prod"],"limit":10}'
```

**Python SDK**
```python
res = client.find(query="how to authenticate users", target_uri="viking://resources", options={"tags": ["env=prod"], "since": "7d"})
```

**TypeScript SDK**
```typescript
const res = await client.find("authentication", { targetUri: "viking://resources/docs/" });
```

**Go SDK**
```go
res, err := client.Find(ctx, "how to authenticate users", &openviking.FindOptions{TargetURI: "viking://resources/docs", Limit: 10})
```

**响应**（按 `memories`、`resources`、`skills` 分组并含 `total`；每条 `MatchedContext` 含 `uri`、`context_type`、`level`、`score`、`abstract`、`overview`、`category`、`match_reason`，可选 `content`，Item 命中另含 `item_uuid`/`item_attrs`/`item_extra_info`）：
```json
{
  "status": "ok",
  "result": {
    "memories": [],
    "resources": [
      {
        "context_type": "resource",
        "uri": "viking://resources/docs/auth.md",
        "level": 2,
        "score": 0.84,
        "category": "",
        "match_reason": "",
        "abstract": "OAuth 2.0 and API key authentication guide.",
        "overview": null
      }
    ],
    "skills": [],
    "total": 1
  }
}
```

## 会话感知与上下文组装检索（`search`）

`POST /api/v1/search/search` 支持 `mode="list"`（默认）和 `mode="context"`。旧接口 `POST /api/v1/search/recall` 已弃用，请改用 `mode="context"`（详见[会话与记忆 API](memory.md)）。

### 列表模式（`mode="list"`）

继承 `find` 的全部参数（须提供 `query` 或 `image_url`，纯过滤查询请用 `find`），另增：

| 字段 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `search_type` | string | 否 | `"semantic"` | `"semantic"`（向量召回）或 `"keywords"`（远程 VikingDB BM25 全文召回；须提供非空 `query`，拒绝 `image_url`） |
| `mode` | string | 否 | `"list"` | `"list"`（排序命中列表）或 `"context"`（组装上下文块） |
| `session_id` | string | 否 | `null` | 会话 ID；开启 `retrieval.enable_intent=true` 且会话有内容时用于意图规划（SDK：`session`；图片与 Item 模式跳过） |
| `args` | object | 否 | `null` | `search_type="keywords"` 时支持 `bm25_k1`（>0）、`bm25_b`（`[0, 1]`）、`post_process_input_limit`（`limit`–`2000000`）；或 Item `aggregation`（`max`/`sum`）。未知键报错 |

配置了可用 reranker 时，每条规划查询召回 `2 × limit` 条候选并统一精排返回最多 `limit` 条（多条规划查询时总数可超 `limit`；Item 模式下 `limit` 限制总 Item 数）。

**HTTP API**
```bash
curl -X POST http://localhost:1933/api/v1/search/search \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"query":"best practices","session_id":"abc123","context_type":"resource","events_time_decay_protection":"1d","limit":10}'
```

**Python SDK**
```python
res = client.search(query="best practices", session_id="abc123", options={"context_type": "resource", "since": "2h"})
```

**TypeScript SDK**
```typescript
const res = await client.search("authentication", { targetUri: "viking://resources/docs/" });
```

**Go SDK**
```go
res, err := client.Search(ctx, "best practices", &openviking.SearchOptions{SessionID: "abc123", ContextType: "resource", Limit: 10})
```

**响应**：结构与 `find` 相同，执行了意图分析时附带 `query_plan`（`reasoning`、`queries[]`）。

### 上下文组装模式（`mode="context"`）

在单次服务端请求中按 token 预算组装可直接注入的 XML 上下文块（`rendered`），支持有界查询扩展、跨轮去重和可选 LLM 摘要重写。共用 `query`、`image_url`、`context_type`、`limit`（仅无配额模式）、`score_threshold`、`filter`、`tags`、`since`/`until` 和 `events_time_decay_protection`。

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `session_id` | string | `null` | 启用 `query_expansion` 与 `dedup_turns` 必填 |
| `query_expansion` | `"off"` \| `"auto"` | `"auto"` | 有界会话意图扩展（最多 3 条查询，失败回退原查询） |
| `max_tokens` | int | `1600` | Token 预算（`64`–`32000`；CJK ≥ `0x3000` 按 1.5 tok/字，其余按字符数/4） |
| `purpose` | `"chat"` \| `"coding"` | `null` | 六桶预设配额（`chat`：`events:3,entities:3,preferences:1,experiences:1,resources:1,skills:1`；`coding`：`events:1,entities:2,preferences:1,experiences:1,resources:3,skills:2`）；传 `quotas` 时忽略 |
| `quotas` | object | `null` | `events`/`entities`/`preferences`/`experiences`/`resources`/`skills` 分桶上限（`0` 关闭该桶；剩余名额自动让给其他桶；忽略 `limit`） |
| `detail` | string \| object | `null` | 全局或按类别指定最高档位（`abstract`、`overview`、`full`；省略取各类默认档；`"auto"` 已废弃） |
| `dedup_turns` | int | `0` | 冷却窗口：已返回 URI 在后续 N 次召回中跳过（`0`–`100`）；去重记录存于 `{session_uri}/.recall_log.json` |
| `exclude_uris` | string[] | `[]` | 无状态排除列表（最多 200 条；目录 URI 排除整棵子树） |
| `peer_scope` | `"actor"` \| `"all"` | `"all"` | `"actor"` 排除其他 peer |
| `other_peer_penalty` | number \| object | 预设值 | 对其他 peer 命中的分数折损 |
| `rewrite` | bool \| `"auto"` | `false` | 服务端 digest 重写（`auto` 仅在配置了 `query_planner` 时启用） |
| `rewrite_max_bullets` | int | `6` | Digest 条数上限（`1`–`20`） |

**组装与校验规则：**
- **默认档位**：`events` 默认 `overview`（有余量可加深至 `full`）；`entities`/`preferences`/`experiences`/`memories`（仅无配额模式命中）/`resources`/`skills` 默认 `abstract`；目录读取 `.overview.md`（预置导航根不返回）。Skill 包在配额与去重前合并为单条 `<包根>/SKILL.md`。
- **预算与保底**：单条上限为 `max_tokens ÷ 候选数 × 2`（超限时逐档退档而不截断，最低保底裸 `uri`）。`stats.rewrite == "no_relevant"` 时 `digest` 和 `rendered` 均返回 `""`，且不写入去重记录。
- **参数校验**：`mode="list"` 传入 context 专用字段、`mode="context"` 传入 `target_uri` 或 `read_content=true`、或 `quotas` 含未知键均返回 `400`。被忽略字段（`level` 或分桶时的 `limit`）记入 `stats.ignored`。

**HTTP API**
```bash
curl -X POST http://localhost:1933/api/v1/search/search \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"query":"继续刚才的重构","mode":"context","session_id":"cc-1a2b3c","purpose":"coding","dedup_turns":5,"max_tokens":3000}'
```

**TypeScript SDK**
```typescript
const ctx = await client.searchContext("continue that refactor", { sessionId: "cc-1a2b3c", purpose: "coding", maxTokens: 3000 });
```

**响应**：
```json
{
  "status": "ok",
  "result": {
    "entries": [
      {"uri": "viking://user/default/memories/events/2026/07/14/tier_design.md", "category": "events", "score": 0.45, "detail": "full", "text": "# Summary\n档位默认策略...", "origin": "self"}
    ],
    "rendered": "<memory uri=\"viking://user/default/memories/events/2026/07/14/tier_design.md\" type=\"events\" score=\"0.45\" detail=\"full\">\n# Summary\n档位默认策略...\n</memory>",
    "digest": "",
    "stats": {"candidates": 13, "returned": 1, "max_tokens": 3000, "used_tokens": 210, "query_expansion": "used", "rewrite": "off"}
  }
}
```

## Item Search（预览） {#item-search-preview}

仅支持配置了 Item 字段的商业版 VikingDB 集合（按 `account_id` 分片、`uri` 为 path 类型、`list<string>` `item_uuids` 按 `union` 继承、根节点存储 `item_attrs`）；本地索引返回 HTTP `501`。

- 通过 [`mkdir`](filesystem.md)、[`add_resource`](resources.md) 或 [`install_skill`](skills.md)（默认关闭）传入 `as_item=true` 与可选字符串键值对 `item_attrs` 声明 Item 目录。重导或在可索引目录间移动时保留 `item_uuid`；移入 `viking://system` 会清理源子树声明。
- 在 `POST /api/v1/search/find` 或 `POST /api/v1/search/search`（`mode="list"`）中传 `search_as_item=true`；搭配 `level: [2]` 匹配正文文件并归并至 `level=0` Item 根，按 `args.aggregation`（默认 `"max"` 或 `"sum"`）聚合后应用 `score_threshold`。
- 必须提供 `query` 或 `image_url`（不支持纯过滤），直接使用引擎分数，跳过会话上下文，且 `read_content`、`include_provenance` 和 `events_time_decay_protection` 须保持默认值。

```json
{
  "query": "港口日落",
  "target_uri": "viking://resources/videos/harbor",
  "level": [2],
  "search_as_item": true,
  "args": {"aggregation": "max"}
}
```

## 正则搜索（`grep`）

`POST /api/v1/search/grep` 使用 Rust `regex` 语法逐行匹配文件内容（不支持环视与反向引用）。传入多条 URI 时按 URI 顺序合并去重。

| 字段 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `uri` | string \| string[] | 是 | — | 单条 URI 或 1–10 条 `viking://` URI 列表 |
| `pattern` | string | 是 | — | Rust `regex` 逐行匹配模式 |
| `case_insensitive` | bool | 否 | `false` | 忽略大小写 |
| `exclude_uri` | string | 否 | `null` | 要排除的 URI 前缀 |
| `node_limit` | int | 否 | `256` | 最大返回命中数 |
| `level_limit` | int | 否 | `10` | 最大目录遍历深度 |
| `tags` | string[] | 否 | `null` | 匹配前按全部 `k=v` 标签预过滤文件（AND） |
| `include_tags` | bool | 否 | `false` | 不过滤时也在每条命中中返回 `tags` |
| `before_context` / `after_context` | int | 否 | `0` | 每条命中前后返回的上下文行数 |
| `strict` | bool | 否 | `false` | 跳过全文索引候选召回，直接扫描文件系统原文（仍受 `node_limit`、`level_limit` 和 ACL 约束） |

**完整性与 `notice` 契约：**
- 原生文件系统 grep 在 ACL 过滤前应用 `node_limit`，截断时返回 `limit_reached: true`；BM25 候选达到上限时返回 `candidate_limit_reached: true`。
- 只要使用了索引候选召回，无论是否命中或达到上限，响应均携带 `result.notice`（文件系统直扫及 `strict=true` 省略）：
  > This search used index-based candidate retrieval, so results may be incomplete. For strict search, call grep again with the same parameters and set strict=true.

**HTTP API**
```bash
curl -X POST http://localhost:1933/api/v1/search/grep \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"uri":"viking://resources","pattern":"authentication","case_insensitive":true,"before_context":1,"after_context":1,"tags":["team=search"],"strict":false}'
```

**Python SDK**
```python
res = client.grep(uri="viking://resources", pattern="authentication", case_insensitive=True, node_limit=1024, tags=["team=search"])
```

**TypeScript SDK**
```typescript
const res = await client.grep("viking://resources/docs/", "authentication", { tags: ["team=search", "env=prod"] });
```

**Go SDK**
```go
limit := 1024
res, err := client.Grep(ctx, "viking://resources", "authentication", &openviking.GrepOptions{CaseInsensitive: true, NodeLimit: &limit})
```

**响应**：
```json
{
  "status": "ok",
  "result": {
    "matches": [
      {
        "uri": "viking://resources/docs/auth.md",
        "line": 15,
        "content": "User authentication is handled by...",
        "before_context": [{"line": 14, "content": "## Authentication"}],
        "after_context": [{"line": 16, "content": "Configure an API key before sending requests."}],
        "tags": ["team=search"]
      }
    ],
    "count": 1
  }
}
```

## 通配符匹配（`glob`）

`POST /api/v1/search/glob` 按 shell 通配符（`*`、`**`、`?`、`[]`）相对各根目录匹配 URI，结果按 URI 顺序合并去重。

| 字段 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `pattern` | string | 是 | — | Glob 模式（如 `**/*.md`） |
| `uri` | string \| string[] | 否 | `"viking://"` | 单条或 1–10 条起始根 URI |
| `node_limit` | int | 否 | `256` | 最大返回匹配数 |
| `extra_fields` | string[] | 否 | `null` | 附加 `name`、`uri`、`path`、`type`、`size`、`mode`、`mtime`、`locked`、`id`、`count`（传入后 `matches` 由 URI 字符串变为条目对象） |
| `tags` | string[] | 否 | `null` | 按全部 `k=v` 标签过滤（AND；返回含 `tags` 的条目对象） |
| `include_tags` | bool | 否 | `false` | 返回每条命中的 `tags`（返回条目对象） |

**HTTP API**
```bash
curl -X POST http://localhost:1933/api/v1/search/glob \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"pattern":"**/*.md","uri":"viking://resources","tags":["team=search"],"include_tags":true}'
```

**Python SDK**
```python
res = client.glob(pattern="**/*.md", uri="viking://resources", tags=["team=search"])
```

**TypeScript SDK**
```typescript
const res = await client.glob("**/*.md", "viking://resources/docs/", { tags: ["team=search", "env=prod"] });
```

**Go SDK**
```go
res, err := client.Glob(ctx, "**/*.md", "viking://resources", &openviking.GlobOptions{NodeLimit: openviking.Int(1024)})
```

**响应**（默认返回 URI 字符串数组；指定 `extra_fields`、`tags` 或 `include_tags=true` 时返回条目对象数组）：
```json
{
  "status": "ok",
  "result": {
    "matches": ["viking://resources/docs/api.md", "viking://resources/docs/guide.md"],
    "count": 2
  }
}
```

## 相关文档

- [检索与召回指南](../../guides/features/retrieval.md)
- [提取与检索机制](../../concepts/extraction-and-retrieval.md)
- [资源与内容 API](content.md)
- [会话与记忆 API](memory.md)
- [上下文模型](../../concepts/context-model.md)
