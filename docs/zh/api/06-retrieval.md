# 检索

OpenViking 提供向量相似度搜索、BM25 关键词检索、带会话上下文的智能检索、按 token 预算组装的上下文检索、Item 聚合检索、正则行匹配（`grep`）以及通配符路径匹配（`glob`）。所有 JSON 响应均遵循 [SDK、HTTP 与 CLI 约定](01-overview.md)。

## 端点总览

| 方法 | 路径 | 权限 | 说明 |
|------|------|------|------|
| `POST` | `/api/v1/search/find` | `USER / ADMIN / ROOT` | 直接执行向量、图片或纯过滤搜索（无会话、不重排） |
| `POST` | `/api/v1/search/search` | `USER / ADMIN / ROOT` | 会话感知排序检索（`mode="list"`）或上下文组装（`mode="context"`） |
| `POST` | `/api/v1/search/grep` | `USER / ADMIN / ROOT` | 逐行 Rust `regex` 正则搜索（返回文件 `size`，支持 `strict` 扫描） |
| `POST` | `/api/v1/search/glob` | `USER / ADMIN / ROOT` | Shell 通配符路径匹配（`*`、`**`、`?`、`[]`） |

## 通用检索规则

| 方面 | `find` | `search` |
|------|--------|----------|
| 意图分析 | 否 | 仅当会话有摘要/消息且 `retrieval.enable_intent=true` 时执行 |
| 会话上下文 | 不使用 | 可选（`session_id`） |
| 查询扩展 | 否 | 启用意图分析且有会话内容时执行 |
| 重排（Rerank） | 从不使用（仅向量分） | `mode="list"`：配置可用 Rerank 时用于文本查询（召回 `2 × limit` 精排一次）；`mode="context"`：仅开启 `retrieval.apply_rerank_to_context=true` 时执行 |
| 默认结果数 | `10` | `mode="list"` 每条规划查询最多 `10` 条；`mode="context"` 无配额时 `10` 条 |
| 使用场景 | 简单查询、图片查询或纯过滤查询 | 对话式检索或可直接注入的上下文组装 |

- **目标解析与 Peer 范围**：`target_uri` 为空时，非 ROOT 检索默认搜索当前用户根 `viking://user/{user}` 与公共 `viking://resources`。个人目录别名（~）`viking://~/memories`、`viking://~/resources`、`viking://~/skills` 按认证身份展开为规范路径；无 uid 的 `viking://user/memories`（及 `resources`、`skills`、`peers`、`privacy`、`sessions` 同类写法）会被拒绝。如需把当前用户的 peer 集合过滤到单个 peer，请发送请求头 `X-OpenViking-Actor-Peer: <peer_id>` 或配置 SDK/CLI 的 `actor_peer_id`（见[多租户：Peer 集合过滤](../concepts/11-multi-tenant.md#peer-restricted-view)）。
- **分数与阈值**：未指定 `score_threshold` 时，重排（Rerank）路径默认使用 `rerank.threshold`（默认 `0.1`），纯向量路径（含 `find()` 与 Rerank 失败回退）默认 `0`。`score` 并非总在 `[0, 1]` 内，运行时 metric 与纯 dense 尺度见[运行时观测（`observer.vikingdb`）](18-observer.md#observer-vikingdb)。
- **图片检索**：多模态 Embedding 模型接受 `image_url`（`data:image/...;base64,...`、`http(s)://` 或 `viking://` URI），默认检索 L2 resource 叶子节点（可匹配文本或图片资源；纯文本模型拒绝图片查询；仅作用于开启该能力后向量化或重索引的图片）。
- **检索标签与元数据过滤**：`tags` 接受 `key=value` 字符串（保留输入大小写）并按 AND 组合。完整索引写回或显式标签更新时会丢弃遗留非法标签（读取只过滤不改写存储；如需不重算向量修复，调用 `POST /api/v1/content/set_tags` 传 `{"uri": "<uri>", "tags": [], "mode": "append"}`，目录子树按需加 `"recursive": true`；`default` 等裸值会被移除）。`filter` 接受元数据过滤 DSL 对象，并与 `context_type`、`since`/`until`（`time_field`）及 `tags` 合并（见[元数据过滤 DSL](#metadata-filter-dsl)）。
- **遥测（Telemetry）**：在 `find` 或 `search` 中传 `telemetry: true`（或 `TelemetryRequest` 对象）可在顶层响应中返回可选的 `telemetry` 摘要。
- **事件时间衰减（`events_time_decay_protection`）**：作用于语义 `find()` 及 `search`（`mode="list"` 与 `mode="context"`）中带 `memory_type=events` 标签的命中（由记忆提取写入 user/peer 事件 L2 记录；按标签判断，不从 URI/层级推断；存量数据不补标签；直接刷新内容与普通标签更新保留原类型）。无标签/非事件命中、纯过滤 `find()`、`recall`、`grep`、`glob` 不受影响。取值：`null`/省略（关闭）、`"0"`（立即衰减）或非负 `"Xm"`/`"Xh"`/`"Xd"`（保护期内 `time_score=1` 保持原分，之后基于已索引 `updated_at` 与请求时间绝对差按服务端维护的指数曲线衰减，与 VikingDB 算子一致，无需改 `ov.conf`/`ovcli.conf`）。后端拆分为 `memory_type=events` 与互补非事件两路（保留原权限/目录/level 过滤，无需 peer ID）后合并：本地 C++ 引擎将事件窗口最多放大 3 倍（上限 `100,000`，有界近似；HTTP 向量服务透传同规则），云端用 VikingDB 分数融合（`limit + offset`），cuVS 用原生索引，分布式 openGauss 按普通检索计分。衰减在向量引擎召回阶段、模型重排前完成（开启 Rerank 时两路各请求 `2 × limit`，如 `limit=10` → 每路 ≤20、本地事件引擎内部 ≤60、合并后 ≤20 进模型；模型后不再衰减；Rerank 失败保留已衰减召回分；不混入父目录分或热度分）。list 响应额外暴露召回阶段的 `origin_score` 与 `time_score`（乘积不一定等于成功重排后的 `score`）。

### 元数据过滤 DSL {#metadata-filter-dsl}

`filter` 接收结构化谓词树，并与顶层快捷参数（`context_type`、`since`/`until`、`tags`）按 AND 合并：

| 操作符（`op`） | 字段 | 说明 |
|----------------|------|------|
| `must` / `must_not` | `field`、`conds`（数组） | 包含或排除匹配 `conds` 值的记录 |
| `prefix` / `contains` / `regex` | `field`、`conds`（数组） | 字符串前缀、子串或正则匹配 |
| `range` / `range_out` / `time_range` | `field`、`gt`/`gte`/`lt`/`lte` | 数值或 ISO-8601 时间范围条件 |
| `and` / `or` | `conds`（谓词数组） | 嵌套过滤节点的逻辑组合 |

```json
{
  "op": "and",
  "conds": [
    {"op": "must", "field": "context_type", "conds": ["memory", "resource"]},
    {"op": "time_range", "field": "updated_at", "gte": "2026-03-01T00:00:00Z"}
  ]
}
```

## 语义与上下文检索

### 语义查找（Find） {#find}

`POST /api/v1/search/find` · 权限：`USER / ADMIN / ROOT`

以 QUICK 模式执行单次全局向量检索，不使用会话上下文、意图分析或重排（Rerank）。支持文本查询、多模态图片查询、纯过滤查询与 Item Search。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `query` | Body | `string` | 否 | `""` | 查询文本；图片查询或纯过滤查询可省略 |
| `image_url` | Body | `string \| string[]` | 否 | `null` | 单个或有序图片 URI 数组（`data:image/...;base64,...`、`http(s)://`、`viking://`）；需多模态 Embedding |
| `target_uri` | Body | `string \| string[]` | 否 | `""` | 限定搜索范围的一条或多条 URI 前缀 |
| `context_type` | Body | `string \| string[]` | 否 | `null` | 限定 `"memory"`、`"resource"` 和/或 `"skill"` |
| `tags` | Body | `string[]` | 否 | `null` | 显式 `key=value` 检索标签（保留输入大小写），多项按 AND 组合 |
| `limit` | Body | `integer` | 否 | `10` | 最大返回结果数（`>= 1`） |
| `node_limit` | Body | `integer` | 否 | `null` | 可选 HTTP 别名；提供时覆盖 `limit`（`>= 1`） |
| `score_threshold` | Body | `number` | 否 | `null` | 最低相关性分数阈值 |
| `filter` | Body | `object` | 否 | `null` | 元数据过滤 DSL 对象 |
| `since` | Body | `string` | 否 | `null` | 时间下界（`2h`、ISO 8601、`YYYY-MM-DD`；无时区按 UTC；CLI `--after`） |
| `until` | Body | `string` | 否 | `null` | 时间上界（`30m`、ISO 8601、`YYYY-MM-DD`；无时区按 UTC；CLI `--before`） |
| `time_field` | Body | `string` | 否 | `"updated_at"` | `since`/`until` 使用的时间字段：`"updated_at"` 或 `"created_at"` |
| `level` | Body | `integer \| string \| integer[]` | 否 | `null` | 限定层级：`0`（L0）、`1`（L1）、`2`（L2）或 `"0,1,2"`（CLI `--level`/`-L`） |
| `search_as_item` | Body | `boolean` | 否 | `false` | 传 `true` 开启 [Item Search](#item-search-preview) |
| `args` | Body | `object` | 否 | `null` | Item 聚合参数（`{"aggregation": "max" \| "sum"}`，默认 `"max"`） |
| `events_time_decay_protection` | Body | `string \| null` | 否 | `null` | 事件时间衰减保护期（`null`、`"0"`、`"Xm"`/`"Xh"`/`"Xd"`）；要求提供 `query` 或 `image_url` |
| `include_provenance` | Body | `boolean` | 否 | `false` | 在响应中附带 provenance / query-plan 细节 |
| `read_content` | Body | `boolean` | 否 | `false` | 按可见内容 read 语义读取每个最终命中并内联到 `content`（单项失败保留原命中；请用 `limit` 控制体积） |
| `telemetry` | Body | `boolean \| object` | 否 | `false` | 附带操作遥测摘要 |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/search/find \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"query":"how to authenticate users","target_uri":"viking://resources","tags":["env=prod","team=search"],"since":"7d","time_field":"created_at","limit":10}'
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

**返回字段**：`memories`、`resources`、`skills` 为 `MatchedContext` 列表（含 `uri`、`context_type`、`level`、`abstract`、`overview`、`category`、`score`、`match_reason`，`read_content=true` 时含 `content`，事件衰减时含 `origin_score`/`time_score`，Item 命中含 `item_uuid`/`item_attrs`/`item_extra_info`），另含 `total` 及可选的 `query_results`/`telemetry`。渐进式读取时，语义 L0/L1 命中指向 `.abstract.md`/`.overview.md`（调用[内容 `overview`](12-content.md) 需传其父目录），L2 命中可直接 `read`。错误：`400 INVALID_ARGUMENT`（未知字段、非法 URI/标签、无查询/图片时启用衰减）、`501 UNIMPLEMENTED`（本地索引传 `search_as_item=true`）。

**SDK**：Python `client.find(query, target_uri="", limit=10, image=None, options={"context_type", "tags", "since", "until", "time_field", "level", "filter", "score_threshold", "read_content", "events_time_decay_protection", "search_as_item", "args", "include_provenance", "telemetry"})` · TypeScript `client.find(query, { targetUri, image, limit, nodeLimit, scoreThreshold, filter, contextType, since, until, timeField, level, tags, includeProvenance, readContent, eventsTimeDecayProtection, telemetry })` · Go `client.Find(ctx, query, &openviking.FindOptions{TargetURI, Image, Limit, ScoreThreshold, Filter, ContextType, Since, Until, TimeField, Level, Tags, ReadContent, EventsTimeDecayProtection})`

### 排序搜索（List 模式） {#search}

`POST /api/v1/search/search` · 权限：`USER / ADMIN / ROOT`

结合会话上下文规划查询的语义或 BM25 关键词检索，返回排序命中列表（默认 `mode="list"`）。普通 `search()` 要求文本 `query` 或 `image_url`（纯过滤请用 `find`）；仅当 `retrieval.enable_intent=true` 且 `session_id` 有摘要或消息时才调用 LLM 规划查询（图片与 Item 查询跳过会话规划）。

**请求参数**

继承 `find` 的全部 19 个请求体参数（`limit` 为每条规划查询的上限，因此总数可能超过 `limit`；Item 模式下为分类前总 Item 上限），另含：

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `mode` | Body | `string` | 否 | `"list"` | `"list"` 返回排序命中；设为 `"context"` 进入[上下文组装模式](#search-mode-context) |
| `search_type` | Body | `string` | 否 | `"semantic"` | `"semantic"`（向量召回）或 `"keywords"`（远程 VikingDB 全文 BM25 召回；需非空 `query`，拒绝 `image_url`） |
| `session_id` | Body | `string` | 否 | `null` | 用于意图分析与查询扩展的会话 ID（Item 模式忽略且不加载会话） |
| `args` | Body | `object` | 否 | `null` | `search_type="keywords"` 且 `mode="list"` 时的引擎参数：`bm25_k1`（`float > 0`）、`bm25_b`（`[0, 1]`）、`post_process_input_limit`（有效 `limit`/`node_limit` 至 `2000000`）；或 Item `aggregation`（`"max"`/`"sum"`）。拒绝未知键 |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/search/search \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"query":"best practices","session_id":"abc123","context_type":"resource","since":"2h","events_time_decay_protection":"1d","limit":10}'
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
      "reasoning": "User is asking about OAuth implementation best practices.",
      "queries": [
        {"query": "OAuth 2.0 best practices", "context_type": "resource", "intent": "Find OAuth guidelines", "priority": 3}
      ]
    },
    "total": 1
  }
}
```

**返回字段**：`memories`、`resources`、`skills`、`total` 同 `find`，执行意图分析时另附 `query_plan`（`reasoning`、`queries[]`）。错误：`400 INVALID_ARGUMENT`（`mode="list"` 下传入 context 专用参数、`keywords` 传空查询或 `image_url`、未知 `args` 键）、`501 UNIMPLEMENTED`。

**SDK**：Python `client.search(query, session_id=None, target_uri="", limit=10, image=None, options={"search_type", "args", "context_type", "tags", "since", "until", "level", "read_content", "events_time_decay_protection", "search_as_item"})` · TypeScript `client.search(query, { sessionId, searchType, args, targetUri, image, limit, contextType, tags, since, until, level, readContent, eventsTimeDecayProtection })` · Go `client.Search(ctx, query, &openviking.SearchOptions{SessionID, SearchType, TargetURI, Image, Limit, ContextType, Tags, Since, Until, Level, ReadContent, EventsTimeDecayProtection})`

### 上下文组装（Context 模式） {#search-mode-context}

`POST /api/v1/search/search` · 权限：`USER / ADMIN / ROOT`

单次请求把检索结果组装为可直接注入的 XML 上下文块（`rendered`，`mode="context"`）：包含 L1 有界查询扩展（最多 3 条查询、超时熔断）、L0 分桶或全域检索（开启 `retrieval.apply_rerank_to_context=true` 时可选重排）、L2 token 预算档位填充与跨轮去重，以及可选 L3 摘要重写。替代已废弃的 `POST /api/v1/search/recall`（见[记忆](16-memory.md)）。

**请求参数**

共用 list 模式的 `query`、`search_type`、`image_url`、`context_type`、`limit`（仅无配额时生效，`purpose`/`quotas` 生效时忽略）、`node_limit`、`score_threshold`、`filter`、`tags`、`since`、`until`、`time_field`、`events_time_decay_protection`、`telemetry`（`target_uri`、`read_content=true`、`args` 返回 `400`；被忽略的 `level` 与 `limit` 记入 `stats.ignored`），另含：

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `mode` | Body | `string` | 是 | `"list"` | 必须设为 `"context"` |
| `session_id` | Body | `string` | 否 | `null` | 启用 `query_expansion` 与服务端 `dedup_turns` 时必需 |
| `query_expansion` | Body | `string` | 否 | `"auto"` | `"auto"`（结合会话有界扩展，失败回退原查询）或 `"off"` |
| `max_tokens` | Body | `integer` | 否 | `1600` | token 预算（`64`–`32000`；CJK ≥ `0x3000` 按 `1.5` tok/字，其余 `chars/4`） |
| `quotas` | Body | `object` | 否 | `null` | 各桶上限（键：`events`/`entities`/`preferences`/`experiences`/`resources`/`skills`；`0` 关闭该桶，剩余名额顺延；忽略 `limit`） |
| `purpose` | Body | `string` | 否 | `null` | 六域预设（总数 10）：`"chat"`（`events:3, entities:3, preferences:1, experiences:1, resources:1, skills:1`）或 `"coding"`（`events:1, entities:2, preferences:1, experiences:1, resources:3, skills:2`）；显式传 `quotas` 时忽略 |
| `detail` | Body | `string \| object` | 否 | `null` | 全局或按类别的起始/最高档（`"abstract"`、`"overview"`、`"full"`，如 `{"events":"overview","preferences":"abstract"}`）；省略按类别默认档（`"auto"` 已废弃） |
| `dedup_turns` | Body | `integer` | 否 | `0` | 按会话召回次数的冷却窗口（`0`–`100`），账本位于 `{session_uri}/.recall_log.json` |
| `exclude_uris` | Body | `string[]` | 否 | `[]` | 无状态去重（最多 200 条，与 `dedup_turns` 取并集）；目录 URI 排除整棵子树（仅排除目录节点本身需回传 `.abstract.md`/`.overview.md`） |
| `peer_scope` | Body | `string` | 否 | `"all"` | `"actor"` 排除其他 peer（保留全局、自有与当前 actor）；`"all"` 包含全部 |
| `other_peer_penalty` | Body | `number \| object` | 否 | 按类别默认值 | 对其他 peer 命中的分数折损 |
| `rewrite` | Body | `boolean \| string` | 否 | `false` | 服务端摘要重写（`true`、`false`，或配置 `query_planner` 时用 `"auto"`） |
| `rewrite_max_bullets` | Body | `integer` | 否 | `6` | 摘要条数上限（`1`–`20`） |

**档位、重排与组装规则**：

| 类别 | 默认档 | 剩余预算上限 | 说明 |
|------|--------|--------------|------|
| `events` | `overview` | `full` | 唯一默认档需回读正文的文件类型（提取 `# Summary`） |
| `entities` / `preferences` / `experiences` | `abstract` | `abstract` | 短正文已完整存入摘要标量 |
| `resources` / `skills` | `abstract` | `abstract` | 256 字符语义摘要或 `SKILL.md` frontmatter 摘要；加深需显式指定 |
| `memories` | `abstract` | `abstract` | 四个具名类型外的内置记忆（`cases`、`patterns`、`tools`、`trajectories`、技能使用记忆）；仅无配额检索可达（`detail`/`other_peer_penalty` 可命名，`quotas` 不可） |
| 目录命中 | `overview` | `overview` | 读取 `.overview.md` 伴随文件；预置作用域目录（`viking://resources`、`viking://agent` 及其预置子目录、用户根及其一级目录）不作为条目返回 |

- **Skill 归并与保底**：Skill 包内各文件/目录向量在配额与 `dedup_turns` 前归并为一条 `<包根>/SKILL.md`（使用包摘要，未生成时退为裸 `uri`）。单条上限为 `max_tokens ÷ 候选条数 × 2`，超限时逐档退档不截断（记忆类摘要超限回落至更短的概览档，`resources`/`skills` 退为裸 `uri`；最后一轮剩余预算全文加深仅受 `max_tokens` 约束）。概览骨架按来源提取：记忆取 `# Summary`，代码取 `code_outline` 签名，长文档取标题树加首段。
- **Context 重排（Rerank）**：服务端开启 `retrieval.apply_rerank_to_context=true` 且 `rerank` 可用时，文本查询对合并去重后的候选按原始 `query` 与扩展查询拼接文本统一重排一次（无配额召回 `2 × limit`，分桶每桶最多 `2 × quota` 且空余名额顺延；Skill 按包摘要打分；`other_peer_penalty` 叠加其上；`score_threshold` 过滤最终分数；文本为空或调用失败保留向量分；图片查询跳过；结果记入 `stats.rerank`：`{used, candidates, capped}`）。

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/search/search \
  -H "Content-Type: application/json" -H "Authorization: Bearer $OPENVIKING_API_KEY" \
  -d '{"query":"continue that refactor","mode":"context","session_id":"cc-1a2b3c","query_expansion":"auto","dedup_turns":5,"purpose":"coding","max_tokens":3000}'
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
        "text": "# Summary\n档位模型改为按类别定义默认档。",
        "origin": "self"
      }
    ],
    "rendered": "<memory uri=\"viking://user/default/memories/events/2026/07/14/tier_design.md\" type=\"events\" score=\"0.45\" detail=\"full\">\n# Summary\n档位模型改为按类别定义默认档。\n</memory>",
    "digest": "",
    "stats": {
      "candidates": 13,
      "returned": 13,
      "dropped": 0,
      "deduped": 0,
      "max_tokens": 3000,
      "used_tokens": 2510,
      "per_entry_cap": 462,
      "detail": null,
      "tier_counts": {"full": 4, "overview": 2, "abstract": 7},
      "fill": {"floor_tokens": 1890, "overview_upgrades": 0, "full_upgrades": 4, "spare_upgrades": 0},
      "query_expansion": "used",
      "rewrite": "off",
      "rewrite_usage": null,
      "excluded": 0,
      "dedup": {"turns": 5, "status": "ok", "cooled": 2, "turn": 34}
    }
  }
}
```

**返回字段**：`entries[]`（`uri`、`category`、`score`、`detail`：`"full"`/`"overview"`/`"abstract"`/`"uri"`、`text`、`origin`）、`rendered`（扁平 XML 块）、`digest`，以及 `stats`（预算、档位统计、`rewrite`：`"off"`/`"ok"`/`"no_relevant"`/`"failed"`/`"timeout"`、`dedup`，可选 `retrieval_errors`、`rerank`、`ignored`）。当 `stats.rewrite == "no_relevant"` 时，保留 `entries` 供检查，`digest` 与 `rendered` 均为空字符串且 URI 不记入 `dedup_turns`。错误：`400 INVALID_ARGUMENT`（传 `target_uri`、`read_content=true`、`args` 或未知 `quotas`/`detail` 键）。

**SDK**：Python `client.search_context(query, session_id=None, limit=10, image=None, options={"max_tokens", "purpose", "quotas", "detail", "query_expansion", "dedup_turns", "exclude_uris", "peer_scope", "other_peer_penalty", "rewrite", "rewrite_max_bullets"})` · TypeScript `client.searchContext(query, { sessionId, maxTokens, purpose, quotas, detail, queryExpansion, dedupTurns, excludeUris, peerScope, otherPeerPenalty, rewrite, rewriteMaxBullets })` · Go `client.SearchContext(ctx, query, &openviking.SearchContextOptions{SessionID, MaxTokens, Purpose, Quotas, Detail, QueryExpansion, DedupTurns, ExcludeURIs, PeerScope, OtherPeerPenalty, Rewrite, RewriteMaxBullets})`

## Item Search（预览） {#item-search-preview}

仅支持配置了 Item 字段的商业版 VikingDB 集合（本地索引返回 HTTP `501`）。Item Search 按声明的目录归并文件命中，例如视频的字幕与镜头说明同时命中时，该视频目录只返回一次。

- **声明**：通过 [`mkdir`](03-filesystem.md#mkdir)、[`add_resource`](02-resources.md#add-resource) 或 [`add_skill`](04-skills.md#add-skill)（新增 Skill 默认关闭）传入 `as_item=true` 与可选字符串映射 `item_attrs`。重导或在可索引目录间移动保留 `item_uuid`，移入 `viking://system` 会清理源子树声明。
- **查询**：向 `POST /api/v1/search/find` 或 `POST /api/v1/search/search`（`mode="list"`）传入 `search_as_item=true`。`level: [2]` 匹配文件并返回 `level=0` 的 Item 根；`args.aggregation` 取 `"max"`（默认）或 `"sum"`，`score_threshold` 在聚合后生效。要求提供 `query` 或 `image_url`（不支持纯过滤），直接使用引擎分，跳过会话上下文，且 `read_content`、`include_provenance`、`events_time_decay_protection` 须保持默认值。
- **VikingDB 集合要求**：按 `account_id` 分片、`uri` 为 path 字段，`item_uuids`（`list<string>`，按 `uri` 以 `union` 继承）与 `item_attrs`（仅存根）。首次导入须用 `semantic_and_vectors` 构建 L0。`item_attrs` 的 `filter`/`tags` 使用 `key=value` 并在候选记录级过滤，按根属性筛选可能排除命中的 L2 文件。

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

### 正则内容搜索（Grep） {#grep}

`POST /api/v1/search/grep` · 权限：`USER / ADMIN / ROOT`

使用 Rust `regex` 语法逐行匹配文件内容（不支持环视与反向引用）。传入 1～10 个 URI 时按 URI 顺序合并去重；达到 `node_limit` 后，其余根仅校验存在性与读权限（`limit_reached: true`）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `uri` | Body | `string \| string[]` | 是 | — | 单个 Viking URI 或 1～10 个 URI 列表 |
| `pattern` | Body | `string` | 是 | — | 逐行匹配的 Rust `regex` 正则 |
| `case_insensitive` | Body | `boolean` | 否 | `false` | 忽略大小写 |
| `exclude_uri` | Body | `string` | 否 | `null` | 排除在搜索之外的 URI 前缀 |
| `node_limit` | Body | `integer` | 否 | `256` | 最大返回匹配行数 |
| `level_limit` | Body | `integer` | 否 | `10` | 最大目录遍历深度 |
| `tags` | Body | `string[]` | 否 | `null` | 在正则匹配与 `node_limit` 前按全部 `k=v` 标签（AND）过滤候选文件 |
| `include_tags` | Body | `boolean` | 否 | `false` | 不过滤时也在每条命中中返回文件 `tags` |
| `before_context` | Body | `integer` | 否 | `0` | 每条命中之前返回的上下文行数（`>= 0`；仅 HTTP 与 CLI 支持） |
| `after_context` | Body | `integer` | 否 | `0` | 每条命中之后返回的上下文行数（`>= 0`；仅 HTTP 与 CLI 支持） |
| `strict` | Body | `boolean` | 否 | `false` | 跳过全文索引候选召回，直接扫描文件系统原文（HTTP、Python SDK、CLI、MCP 支持；仍受上限与 ACL 约束） |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/search/grep \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"uri":"viking://resources","pattern":"authentication","case_insensitive":true,"before_context":1,"after_context":1,"tags":["team=search","env=prod"]}'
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
        "tags": ["team=search", "env=prod"]
      }
    ],
    "count": 1
  }
}
```

**返回字段**：每条命中包含 `uri`、`line`、`size`（完整文件内容字节数——加密文件取内容过滤前的解密大小，不可用时为 `null`，不可将未知大小当作空文件；字节数不是 token 数，按行 `read` 的 `offset`/`limit` 局部读取也不一定减少存储 I/O）、`content`，可选 `before_context`/`after_context` 及 `tags`（仅在 `tags` 过滤或 `include_tags=true` 时返回，无标签为空数组 `[]`，否则省略以免读取 VectorDB）。顶层字段：`count`、可选 `limit_reached`（原生文件系统 grep 在 ACL 前截断，`true` 表示结果可能不完整，即使可见命中少于 `node_limit`）、可选 `candidate_limit_reached`（BM25 候选达上限时为 `true`）及可选 `notice`（凡经索引候选召回的结果均返回，文件系统/`strict=true`/回退扫描省略）：
> This search used index-based candidate retrieval, so results may be incomplete. For strict search, call grep again with the same parameters and set strict=true.

错误：`400 INVALID_ARGUMENT`（非法正则、URI 超 10 个、非法 URI/标签）、`404 NOT_FOUND`。

**SDK**：Python `client.grep(uri, pattern, case_insensitive=False, node_limit=256, exclude_uri=None, tags=None, include_tags=False, level_limit=10, strict=False)` · TypeScript `client.grep(uri, pattern, { caseInsensitive, nodeLimit, levelLimit, excludeUri, tags, includeTags })` · Go `client.Grep(ctx, uri, pattern, &openviking.GrepOptions{CaseInsensitive, NodeLimit, LevelLimit, ExcludeURI, Tags, IncludeTags})` / `client.GrepMulti(ctx, uris, pattern, opts)`

### 通配符路径匹配（Glob） {#glob}

`POST /api/v1/search/glob` · 权限：`USER / ADMIN / ROOT`

相对每个起始 URI 使用 Shell 通配符（`*` 不含 `/`、`**` 递归目录、`?` 单字符、`[]` 字符范围）匹配路径并按 URI 顺序合并去重；达到 `node_limit` 后，其余根仅校验存在性与读权限。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `pattern` | Body | `string` | 是 | — | Glob 模式（如 `**/*.md`） |
| `uri` | Body | `string \| string[]` | 否 | `"viking://"` | 单个起始 URI 或 1～10 个 URI 列表 |
| `node_limit` | Body | `integer` | 否 | `256` | 最大返回匹配数 |
| `extra_fields` | Body | `string[]` | 否 | `null` | 附加字段：`name`、`uri`、`path`、`type`、`size`、`mode`、`mtime`、`locked`、`id`、`count`（开启后 `matches` 返回条目对象） |
| `tags` | Body | `string[]` | 否 | `null` | 仅保留同时匹配全部 `k=v` 标签的条目（AND，在 `node_limit` 前应用；返回带 `tags` 的条目对象） |
| `include_tags` | Body | `boolean` | 否 | `false` | 不过滤时也在每条命中中返回 `tags`（`matches` 变为条目对象） |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/search/glob \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"pattern":"**/*.md","uri":"viking://resources","tags":["team=search","env=prod"],"include_tags":true}'
```

**返回示例**（携带 `tags`/`include_tags=true`；未指定 `extra_fields`/`tags`/`include_tags` 时返回纯 URI 字符串且不读 VectorDB）

```json
{
  "status": "ok",
  "result": {
    "matches": [
      {"uri": "viking://resources/docs/api.md", "tags": ["team=search", "env=prod"]}
    ],
    "count": 1
  }
}
```

**返回字段**：`matches`（默认 URI 字符串数组；指定 `extra_fields`、`tags` 或 `include_tags=true` 时为含 `uri` 及请求字段的条目对象数组）与 `count`。错误：`400 INVALID_ARGUMENT`（URI 超 10 个、非法 URI/标签）、`404 NOT_FOUND`。

**SDK**：Python `client.glob(pattern, uri="viking://", node_limit=256, extra_fields=None, tags=None, include_tags=False)` · TypeScript `client.glob(pattern, uri, { nodeLimit, tags, includeTags })` · Go `client.Glob(ctx, pattern, uri, &openviking.GlobOptions{NodeLimit, Tags, IncludeTags})` / `client.GlobMulti(ctx, pattern, uris, opts)`

## 相关文档

- [资源管理](02-resources.md) — 资源导入与管理
- [内容 API](12-content.md) — 渐进式 `abstract`、`overview`、`read` 与标签更新
- [文件系统](03-filesystem.md) — 目录浏览与 `mkdir`
- [会话](05-sessions.md) — 会话上下文管理
- [记忆](16-memory.md) — 记忆提取与已废弃的 `recall`
- [运行时观测](18-observer.md) — VikingDB 分数度量与尺度
- [上下文层级](../concepts/03-context-layers.md) — L0/L1/L2
