---
description: 语义查找（find）、会话感知与上下文组装检索（search）、Item Search、正则 grep 及 glob 路径匹配的 HTTP 与 SDK 接口参考。
---

# 检索 API

提供语义向量检索、BM25 关键词检索、按 token 预算组装上下文、Item 聚合检索、正则行匹配和通配符路径匹配的 HTTP 与 SDK 契约。所有接口均遵循[标准响应格式](overview.md)。调优方法与渐进式读取流程见[检索与召回指南](../../features/retrieval.md)。

## 端点总览

| 方法 | 路径 | 说明 |
|---|---|---|
| `POST` | `/api/v1/search/find` | 直接向量、图片或纯过滤检索（无会话、不重排） |
| `POST` | `/api/v1/search/search` | 会话感知排序检索（`mode="list"`）或上下文组装（`mode="context"`） |
| `POST` | `/api/v1/search/grep` | 基于 Rust `regex` 的逐行内容搜索，支持 `strict` 直扫 |
| `POST` | `/api/v1/search/glob` | 通配符路径匹配（`*`、`**`、`?`、`[]`） |

**通用检索规则：**
- **目标解析与 Peer 范围**：`target_uri` 为空时，默认搜索当前用户根 `viking://user/{user}` 与共享 `viking://resources`。个人目录别名须写为 `viking://~/memories`、`viking://~/resources`、`viking://~/skills`（服务端按身份展开为规范路径；无 uid 的 `viking://user/memories` 会被拒绝）。按单 peer 过滤集合请传请求头 `X-OpenViking-Actor-Peer: <peer_id>`（或 SDK `actor_peer_id`），见[多租户与访问控制](../../concepts/multi-tenant-and-access.md)。
- **重排序与分数阈值**：`find` 从不重排（仅用向量分）；`search(mode="list")` 在配置 reranker 时对文本查询执行重排（每条规划查询召回 `2 × limit` 条候选）；`search(mode="context")` 仅在开启 `retrieval.apply_rerank_to_context=true` 时重排。省略 `score_threshold` 时，重排路径默认采用 `rerank.threshold`（`0.1`），纯向量路径（含重排失败回退）默认为 `0`。`score` 尺度取决于底层向量度量与后处理，见[系统与运维 API](system-and-ops.md)。
- **图片检索**：多模态 embedding 模型接受 `image_url`（`data:image/...;base64,...`、`http(s)://` 或 `viking://` URI），默认检索 L2 叶子节点；纯文本模型会拒绝图片输入。
- **事件时间衰减**：作用于语义 `find` 与 `search`（`list`/`context`）中带 `memory_type=events` 标签的命中。`events_time_decay_protection` 取 `null`（关闭）、`"0"`（立即衰减）或 `"Xm"`/`"Xh"`/`"Xd"`（保护期内保持原分，之后基于已索引 `updated_at` 指数衰减）。衰减在向量引擎召回阶段、模型重排前完成；`list` 响应在最终 `score` 外另返回召回阶段的 `origin_score` 与 `time_score`。

## 语义与上下文检索

### 语义查找（Find）

`POST /api/v1/search/find` · 权限：`USER / ADMIN`

执行单次全局向量检索，不触发会话意图分析或重排序。支持文本查询、多模态图片查询、纯过滤查询与 Item Search。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `query` | Body | `string` | 否 | `""` | 查询文本；图片查询或纯过滤查询可省略 |
| `image_url` | Body | `string \| string[]` | 否 | `null` | 图片 URI（`data:image/...;base64,...`、`http(s)://`、`viking://`）；需多模态 embedding |
| `target_uri` | Body | `string \| string[]` | 否 | `""` | 限制检索范围的一条或多条 URI 前缀 |
| `context_type` | Body | `string \| string[]` | 否 | `null` | 限定 `memory`、`resource` 和/或 `skill` |
| `tags` | Body | `string[]` | 否 | `null` | `key=value` 检索标签（保留输入大小写），多项按 AND 组合 |
| `limit` | Body | `integer` | 否 | `10` | 最大返回条数（`>= 1`） |
| `node_limit` | Body | `integer` | 否 | `null` | 可选别名，传入时覆盖 `limit`（`>= 1`） |
| `score_threshold` | Body | `number` | 否 | `null` | 最低相关性分数阈值 |
| `filter` | Body | `object` | 否 | `null` | 元数据过滤表达式 |
| `since` | Body | `string` | 否 | `null` | 时间下界（`2h`、`30m`、ISO 8601、`YYYY-MM-DD`；无时区按 UTC 解析） |
| `until` | Body | `string` | 否 | `null` | 时间上界（格式同 `since`） |
| `time_field` | Body | `string` | 否 | `"updated_at"` | `since`/`until` 对应字段：`"updated_at"` 或 `"created_at"` |
| `level` | Body | `integer \| string \| integer[]` | 否 | `null` | 限定层级：`0`（L0）、`1`（L1）、`2`（L2）或 `"0,1,2"` |
| `search_as_item` | Body | `boolean` | 否 | `false` | 开启 [Item Search](#item-search-preview) |
| `args` | Body | `object` | 否 | `null` | Item 聚合选项，如 `{"aggregation":"sum"}`（默认 `"max"`） |
| `events_time_decay_protection` | Body | `string \| null` | 否 | `null` | 事件时间衰减保护期（`null`、`"0"`、`"7d"`）；须配合 `query` 或 `image_url` |
| `include_provenance` | Body | `boolean` | 否 | `false` | 在响应中附带 provenance 信息 |
| `extra_fields` | Body | `string[]` | 否 | `null` | 按需附加字段：`tags`、`metadata`（仅 `mode="list"` 支持，`search_as_item=true` 不支持） |
| `read_content` | Body | `boolean` | 否 | `false` | 按可见内容语义内联每条命中的完整正文为 `content`（请用 `limit` 控制大小） |
| `telemetry` | Body | `boolean \| object` | 否 | `false` | 在响应中附带操作遥测摘要 |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/search/find \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"query":"how to authenticate users","target_uri":"viking://resources","tags":["env=prod"],"limit":10}'
```

**返回示例**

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

**返回字段说明**：`memories`、`resources`、`skills` 包含 `MatchedContext` 条目（`uri`、`context_type`、`level`、`score`、`abstract`、`size`——来自索引 `metadata`（`__file_info.size`，兼容旧 `description` 双读）的文件字节数，采用存储 `stat.size` 含加密开销，L0/L1 对应 `.abstract.md`/`.overview.md`，Item 根/旧数据/异常为 `null`，`0` 为合法值，可通过 `reindex` 在不重算向量的前提下补齐或校正，`overview`、`category`、`match_reason`，`extra_fields` 包含 `"metadata"` 时附带 `metadata`，`read_content=true` 时附带 `content`，开启事件衰减时附带 `origin_score`/`time_score`，Item 命中另含 `item_uuid`/`item_attrs`/`item_extra_info`）以及 `total`。如需在不重新向量化的前提下清理历史非法标签，可调用 `POST /api/v1/content/set_tags` 传 `{"uri": "<uri>", "tags": [], "mode": "append"}`（目录子树加 `"recursive": true`）。常见错误：`400 INVALID_ARGUMENT`（未知字段、非法标签/URI、无查询文本/图片却传衰减保护期）、`501 UNIMPLEMENTED`（本地索引传 `search_as_item=true`）。
**SDK**：Python `client.find(query, target_uri=..., options=...)` · TypeScript `client.find(query, options)` · Go `client.Find(ctx, query, opts)`

### 会话检索（列表模式）

`POST /api/v1/search/search` · 权限：`USER / ADMIN`

执行会话感知的语义或 BM25 关键词检索并返回排序命中列表（`mode="list"`，默认）。须提供 `query` 或 `image_url`（纯过滤查询请用 `find`）；仅当 `session_id` 有会话内容且开启 `retrieval.enable_intent=true` 时触发意图分析（图片与 Item 模式跳过）。

**请求参数**

继承 `find` 的全部 Body 参数，另增：

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `mode` | Body | `string` | 否 | `"list"` | `"list"` 返回排序命中；设为 `"context"` 启用[上下文组装检索](#search-context-mode) |
| `search_type` | Body | `string` | 否 | `"semantic"` | `"semantic"`（向量召回）、`"keywords"`（远程 VikingDB BM25 全文召回）或 `"hybrid"`（ANN 向量 + BM25 全文双路召回后融合再重排）；`keywords`/`hybrid` 须提供非空 `query` 并拒绝 `image_url`，`hybrid` 另拒绝 `search_as_item` |
| `session_id` | Body | `string` | 否 | `null` | 用于意图分析与查询扩展的会话 ID（Item 模式忽略） |
| `args` | Body | `object` | 否 | `null` | `search_type="keywords"` 或 `"hybrid"` 时支持 `bm25_k1`（`> 0`）、`bm25_b`（`[0, 1]`）、`post_process_input_limit`（`limit`–`2000000`）；或 Item `aggregation`（`"max"`/`"sum"`）。未知键报错 |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/search/search \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"query":"best practices","session_id":"abc123","context_type":"resource","events_time_decay_protection":"1d","limit":10}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "memories": [],
    "resources": [
      {
        "context_type": "resource",
        "uri": "viking://resources/docs/oauth-best-practices/.overview.md",
        "level": 1,
        "score": 0.95,
        "category": "",
        "match_reason": "Context-aware match: OAuth login best practices",
        "abstract": "OAuth 2.0 best practices for login pages.",
        "overview": "Covers token handling, redirect URI validation, and state parameters."
      }
    ],
    "skills": [],
    "query_plan": {
      "reasoning": "Expand OAuth implementation query using session history.",
      "queries": [
        {
          "query": "OAuth 2.0 best practices",
          "context_type": "resource",
          "intent": "Find OAuth implementation guidelines",
          "priority": 3
        }
      ]
    },
    "total": 1
  }
}
```

**返回字段说明**：与 `find` 返回相同的 `memories`、`resources`、`skills` 和 `total`，触发意图分析时额外返回 `query_plan`（`reasoning`、`queries[]`）。列表模式下 `limit` 限制每条规划查询的返回条数（多条扩展查询时 `total` 可超 `limit`；Item 模式下 `limit` 限制总 Item 数）。常见错误：`400 INVALID_ARGUMENT`（`mode="list"` 传入 context 专用字段、`keywords`/`hybrid` 传入 `image_url` 或空 `query`、`hybrid` 传入 `search_as_item`、`args` 含未知键、后端不支持全文索引）。
**SDK**：Python `client.search(query, session_id=..., options=...)` · TypeScript `client.search(query, options)` · Go `client.Search(ctx, query, opts)`

`search_type="hybrid"` 会并发执行 ANN 向量召回与 BM25 全文召回（每个模态各取 `limit` 条；启用重排时各取 `2×limit` 条），按 URI 去重后用归一化 RRF 融合（`k=60`；两路均命中第 1 名得 `1.0`，仅一路命中第 1 名得 `0.5`），再交给与 `semantic` 相同的重排/阈值/截断流程；未配置重排或重排失败时返回融合分数。需后端支持全文索引（`volcengine`/`vikingdb`/`opengauss`）；`find` 接口仍仅支持 semantic；`events_time_decay_protection` 仅作用于向量召回分支。

### 上下文组装检索（Context 模式） {#search-context-mode}

`POST /api/v1/search/search` · 权限：`USER / ADMIN`

在单次服务端请求中按 token 预算组装可直接注入的 XML 上下文块（`rendered`），支持有界查询扩展、跨轮去重和可选服务端摘要重写（`mode="context"`）。

**请求参数**

共用列表模式的 `query`、`search_type`、`image_url`、`context_type`、`limit`（仅无配额模式）、`node_limit`、`score_threshold`、`filter`、`tags`、`since`、`until`、`time_field`、`events_time_decay_protection` 与 `telemetry`（传入 `target_uri`、`read_content=true`、`extra_fields` 或 `args` 返回 `400`；`level` 会被忽略），另增：

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `mode` | Body | `string` | 是 | `"list"` | 必须为 `"context"` |
| `session_id` | Body | `string` | 否 | `null` | 启用 `query_expansion` 与 `dedup_turns` 必填 |
| `query_expansion` | Body | `string` | 否 | `"auto"` | `"auto"`（有界会话扩展，最多 3 条查询，失败回退原查询）或 `"off"` |
| `max_tokens` | Body | `integer` | 否 | `1600` | Token 预算（`64`–`32000`；CJK ≥ `0x3000` 按 1.5 tok/字，其余按字符数/4） |
| `purpose` | Body | `string` | 否 | `null` | 六桶预设配额：`"chat"`（`events:3, entities:3, preferences:1, experiences:1, resources:1, skills:1`）或 `"coding"`（`events:1, entities:2, preferences:1, experiences:1, resources:3, skills:2`）；传 `quotas` 时忽略 |
| `quotas` | Body | `object` | 否 | `null` | `events`、`entities`、`preferences`、`experiences`、`resources`、`skills` 分桶上限（`0` 关闭该桶；剩余名额让给其他桶；忽略 `limit`） |
| `detail` | Body | `string \| object` | 否 | `null` | 全局或按类别指定最高档位（`"abstract"`、`"overview"`、`"full"`；省略取各类默认档；`"auto"` 已废弃） |
| `dedup_turns` | Body | `integer` | 否 | `0` | 冷却窗口：已返回 URI 在后续 N 次会话召回中跳过（`0`–`100`）；去重记录存于 `{session_uri}/.recall_log.json` |
| `exclude_uris` | Body | `string[]` | 否 | `[]` | 无状态排除 URI 列表（最多 200 条；目录 URI 排除整棵子树） |
| `peer_scope` | Body | `string` | 否 | `"all"` | `"actor"` 排除其他 peer；`"all"` 包含所有 peer |
| `other_peer_penalty` | Body | `number \| object` | 否 | 预设值 | 对其他 peer 命中的分数折损 |
| `rewrite` | Body | `boolean \| string` | 否 | `false` | 服务端 digest 重写（`true`、`false` 或 `"auto"`，`"auto"` 需配置 `query_planner`） |
| `rewrite_max_bullets` | Body | `integer` | 否 | `6` | Digest 条数上限（`1`–`20`） |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/search/search \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"query":"继续刚才的重构","mode":"context","session_id":"cc-1a2b3c","purpose":"coding","dedup_turns":5,"max_tokens":3000}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "entries": [
      {
        "uri": "viking://user/default/memories/events/2026/07/14/tier_design.md",
        "category": "events",
        "score": 0.45,
        "detail": "full",
        "text": "# Summary\n档位默认策略按类别区分。",
        "origin": "self"
      }
    ],
    "rendered": "<memory uri=\"viking://user/default/memories/events/2026/07/14/tier_design.md\" type=\"events\" score=\"0.45\" detail=\"full\">\n# Summary\n档位默认策略按类别区分。\n</memory>",
    "digest": "",
    "stats": {
      "candidates": 13,
      "returned": 1,
      "max_tokens": 3000,
      "used_tokens": 210,
      "query_expansion": "used",
      "rewrite": "off",
      "dedup": {"turns": 5, "status": "ok", "cooled": 2, "turn": 34}
    }
  }
}
```

**返回字段说明**：`entries[]`（`uri`、`category`、`score`、`detail`、`text`、`origin`）、`rendered`（可直接注入的 XML 块）、`digest`（重写摘要或 `""`）与 `stats`（预算消耗、`tier_counts`、`query_expansion`、`rewrite` = `"off"|"ok"|"no_relevant"|"failed"|"timeout"`、`dedup`，以及可选 `ignored`、`rerank`、`retrieval_errors`）。默认档位：`events` 默认 `overview`（有余量可加深至 `full`）；`entities`/`preferences`/`experiences`/`memories`（仅无配额模式命中）/`resources`/`skills` 默认 `abstract`；目录读取 `.overview.md`（预置导航根不返回）；Skill 包在配额与去重前合并为单条 `<包根>/SKILL.md`。单条上限为 `max_tokens ÷ 候选数 × 2`（超限时逐档退档而不截断，最低保底裸 `uri`）。当 `stats.rewrite == "no_relevant"` 时，`digest` 和 `rendered` 均返回 `""`，且不写入去重记录。常见错误：`400 INVALID_ARGUMENT`（传 `target_uri`、`read_content=true`、`args` 或未知 `quotas`/`detail` 键）。
**SDK**：Python `client.search_context(query, ...)` · TypeScript `client.searchContext(query, options)` · Go `client.SearchContext(ctx, query, opts)`

## Item Search（预览） {#item-search-preview}

仅支持配置了 Item 字段的商业版 VikingDB 集合（按 `account_id` 分片、`uri` 为 path 类型、`list<string>` `item_uuids` 按 `union` 继承、根节点存储 `item_attrs`）；本地索引返回 `501 UNIMPLEMENTED`。

- 通过[文件系统 API（`mkdir`）](filesystem.md)、[资源 API（`add_resource`）](resources.md)或[技能 API（`add_skill`）](skills.md)（默认关闭）传入 `as_item=true` 及可选字符串键值对 `item_attrs` 声明 Item 目录。重导或在可索引目录间移动时保留 `item_uuid`；移入 `viking://system` 会清理源子树声明。
- 在 `POST /api/v1/search/find` 或 `POST /api/v1/search/search`（`mode="list"`）中传 `search_as_item=true`；搭配 `level: [2]` 匹配正文文件并归并至 `level=0` Item 根，按 `args.aggregation`（默认 `"max"` 或 `"sum"`）聚合后应用 `score_threshold`。
- 须提供 `query` 或 `image_url`（不支持纯过滤），直接使用引擎分数，跳过会话上下文，且 `read_content`、`include_provenance`、`extra_fields` 与 `events_time_decay_protection` 须保持默认值。

```json
{
  "query": "港口日落",
  "target_uri": "viking://resources/videos/harbor",
  "level": [2],
  "search_as_item": true,
  "args": {"aggregation": "max"}
}
```

## 正则与路径匹配

### 正则内容搜索（Grep）

`POST /api/v1/search/grep` · 权限：`USER / ADMIN`

使用 Rust `regex` 语法逐行匹配文件内容（不支持环视与反向引用）。传入多条 URI 时按 URI 顺序合并去重。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `uri` | Body | `string \| string[]` | 是 | — | 单条 URI 或 1–10 条 `viking://` URI 列表 |
| `exclude_uri` | Body | `string` | 否 | `null` | 要排除的 URI 前缀 |
| `pattern` | Body | `string` | 是 | — | Rust `regex` 逐行匹配模式 |
| `case_insensitive` | Body | `boolean` | 否 | `false` | 忽略大小写 |
| `tags` | Body | `string[]` | 否 | `null` | 匹配前按全部 `k=v` 标签预过滤文件（AND） |
| `files_with_matches` | Body | `boolean` | 否 | `false` | 只返回去重的匹配文件 URI（`files`、`count`、`files_scanned`）；`node_limit` 按文件数计数，忽略上下文与行内容 |
| `before_context` | Body | `integer` | 否 | `0` | 每条命中前返回的上下文行数（`>= 0`） |
| `after_context` | Body | `integer` | 否 | `0` | 每条命中后返回的上下文行数（`>= 0`） |
| `extra_fields` | Body | `string[]` | 否 | `null` | 不过滤时按需在每条命中中附加字段（支持 `tags`、`metadata`） |
| `node_limit` | Body | `integer` | 否 | `256` | 最大返回命中行数（`files_with_matches=true` 时为最大文件数） |
| `level_limit` | Body | `integer` | 否 | `10` | 最大目录遍历深度 |
| `strict` | Body | `boolean` | 否 | `false` | 跳过全文索引候选召回，直接扫描文件系统原文（仍受 `node_limit`、`level_limit` 和 ACL 约束） |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/search/grep \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"uri":"viking://resources","pattern":"authentication","case_insensitive":true,"before_context":1,"after_context":1,"tags":["team=search"],"strict":false}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "matches": [
      {
        "uri": "viking://resources/docs/auth.md",
        "line": 15,
        "size": 16384,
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

**返回字段说明**：默认返回 `matches[]`（`uri`、`line`、`size`——完整文件字节数，加密文件为解密后字节数，不可用时为 `null`、`content`，可选 `before_context`/`after_context`、`tags`/`metadata`）与 `count`；设置 `files_with_matches=true`（CLI `-l` / `--files-with-matches`）时仅返回去重的 `files[]`、`count`、`files_scanned`（不返回 `matches` 与行内容，仍保留 `limit_reached`/`candidate_limit_reached`/`notice`）。可选 `limit_reached`（原生文件系统 grep 在 ACL 过滤前应用 `node_limit`，截断时为 `true`）、可选 `candidate_limit_reached`（BM25 候选达上限时为 `true`）及可选 `notice`。只要使用了索引候选召回，无论是否命中或达到上限，响应均携带 `result.notice`（文件系统直扫及 `strict=true` 省略）：
> This search used index-based candidate retrieval, so results may be incomplete. For strict search, call grep again with the same parameters and set strict=true.

常见错误：`400 INVALID_ARGUMENT`（非法正则、超过 10 条 URI、非法 URI/标签）、`404 NOT_FOUND`。
**SDK**：Python `client.grep(uri, pattern, ...)` · TypeScript `client.grep(uri, pattern, options)` · Go `client.Grep(ctx, uri, pattern, opts)` / `client.GrepMulti(ctx, uris, pattern, opts)`

### 通配符路径匹配（Glob）

`POST /api/v1/search/glob` · 权限：`USER / ADMIN`

按 shell 通配符（`*`、`**`、`?`、`[]`）相对各根目录匹配文件与目录 URI，结果按 URI 顺序合并去重。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `pattern` | Body | `string` | 是 | — | Glob 模式（如 `**/*.md`） |
| `uri` | Body | `string \| string[]` | 否 | `"viking://"` | 单条或 1–10 条起始根 URI |
| `node_limit` | Body | `integer` | 否 | `256` | 最大返回匹配数 |
| `extra_fields` | Body | `string[]` | 否 | `null` | 附加 `name`、`uri`、`path`、`type`、`size`、`mode`、`mtime`、`locked`、`id`、`count`、`tags`、`metadata`（传入后 `matches` 由 URI 字符串变为条目对象） |
| `tags` | Body | `string[]` | 否 | `null` | 按全部 `k=v` 标签过滤（AND；返回含 `tags` 的条目对象） |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/search/glob \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"pattern":"**/*.md","uri":"viking://resources","tags":["team=search"],"extra_fields":["tags","metadata"]}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "matches": [
      {
        "uri": "viking://resources/docs/api.md",
        "tags": ["team=search"],
        "metadata": {
          "__file_info": {"size": 2048, "created_by": "u_alice", "updated_by": "u_alice"}
        }
      }
    ],
    "count": 1
  }
}
```

**返回字段说明**：`matches`（默认返回 URI 字符串数组；指定 `extra_fields` 或 `tags` 时返回含 `uri` 及所请求字段的条目对象数组）与 `count`。常见错误：`400 INVALID_ARGUMENT`（超过 10 条 URI、非法 URI/标签）、`404 NOT_FOUND`。
**SDK**：Python `client.glob(pattern, uri=..., ...)` · TypeScript `client.glob(pattern, uri, options)` · Go `client.Glob(ctx, pattern, uri, opts)` / `client.GlobMulti(ctx, pattern, uris, opts)`

## 相关文档

- [检索与召回指南](../../features/retrieval.md)
- [检索机制](../../concepts/retrieval.md)
- [资源与内容 API](content.md)
- [会话与记忆 API](memory.md)
- [上下文模型](../../concepts/context-model.md)
