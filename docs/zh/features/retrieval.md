---
description: 使用 OpenViking 的路径前缀索引、显式 Tag 过滤、L0/L1/L2 层级与时间衰减、BM25 关键词检索、上下文预算组装、多模态以图搜图、Item 聚合以及正则 grep / 路径 glob 精准召回上下文。
---

# 检索

与传统扁平向量库不同，OpenViking 的检索建立在 `viking://` 虚拟文件系统与双层索引之上：**路径前缀索引**、**显式标签（Tag）**、**L0/L1/L2 层级**、**时间窗口与衰减**以及 **ACL / Peer 权限边界**统一作用于语义检索、BM25 关键词检索、上下文组装以及正则/通配匹配。

<RetrievalOverviewDiagram />

完整 HTTP/SDK 参数与响应字段见[检索 API](../reference/api/retrieval.md)；意图分析、全局检索与重排原理见[检索机制](../concepts/retrieval.md)。

## 四条检索路径对比

| 路径 | 适用场景 | 意图分析 / 重排 | 核心能力 |
| --- | --- | --- | --- |
| **`find`** | 快速语义查找、以图搜图、纯条件过滤 | 不做意图分析，不重排（低延迟） | 路径前缀、Tag、类型/层级、时间衰减、多模态图片、纯过滤（可省略 `query`） |
| **`search`（`mode="list"`）** | 多轮对话语义检索、精确术语关键词检索 | 有会话时可启意图规划；配置 Reranker 时对文本重排 | 语义向量或 **BM25 关键词**（`--search-type keywords`）、Item 聚合检索 |
| **`search`（`mode="context"`）** | Agent Prompt 直接注入 | 有界会话查询扩展；可选服务端 `apply_rerank_to_context` | Token 预算、六桶配额（`chat`/`coding`）、档位自动退档、跨轮去重冷却、摘要重写直出 XML |
| **`grep` / `glob`** | 标识符、错误码、配置项与文件路径精确查找 | 不涉及模型调用 | Rust `regex` 逐行搜索（索引候选加速或 `strict` 文件系统直扫）、多根路径通配 |

默认分数阈值随路径区分：未显式传入 `score_threshold` 时，走重排的路径默认采用 `rerank.threshold`（`0.1`），纯向量路径（`find` 或重排回退）默认为 `0`。

## 路径前缀索引与多维过滤

在大规模知识库中，**先用结构维度收窄候选集合，再做语义或关键词打分**，比盲目调大 `limit` 准确得多。以下过滤条件全部在索引与权限边界内生效：

### 1. 路径前缀索引（`--uri` / `target_uri`）

每条索引记录都携带规范 `viking://` 路径，可直接把检索限定到单个项目目录、个人记忆子树或一组目录前缀（支持单条或多条 URI），并自动叠加 ACL 与 `--actor-peer-id` 单 Peer 视图：

```bash
# 只在单个项目文档子树内检索，不扫全库
ov find "OAuth 回调地址校验规则" --uri viking://resources/auth-service

# 明确限定到当前用户的私有记忆空间
ov find "代码评审输出格式偏好" --uri viking://~/memories/preferences

# 结合 --actor-peer-id 限定单一协作对象视图
ov --actor-peer-id review-agent find "历史评审意见" --uri viking://~/peers/review-agent
```

未传 `target_uri` 时，非 ROOT 身份默认搜索当前用户空间（`viking://user/{user}`）与账号共享资源（`viking://resources`）。

### 2. 显式标签过滤（`--tags k=v`）

当业务维度横跨多个目录（例如按团队、环境、发布阶段或模块归类）时，先通过 `ov attrs set-tags` 或写入时打上 `k=v` 标签，检索时传入多个标签按 **AND** 组合过滤——**`find`、`search`、`grep`、`glob` 全链路统一支持**：

```bash
# 给目录子树批量打标签（见文件系统指南）
ov attrs set-tags viking://resources/auth-service --tags team=security,env=prod --recursive

# 语义检索 + 标签 AND 过滤
ov find "密钥轮换步骤" --tags team=security,env=prod

# 正则搜索与路径通配同样支持标签预过滤
ov grep "rotate_key" -u viking://resources --tags team=security,env=prod
ov glob "**/*.md" -u viking://resources --tags team=security
```

### 3. 上下文类型、L0/L1/L2 层级与纯过滤查询

- **按上下文类型过滤（`--context-type`）**：限定 `resource`、`memory`、`skill` 或组合。
- **按层级控粒度（`-L` / `level`）**：`0` 命中目录 L0 摘要、`1` 命中目录 L1 概览、`2` 命中具体文件正文；配合 `--read-content` 可在 `list` 模式直接内联返回正文。
- **元数据与纯过滤（`--filter`）**：`find` 允许省略 `query`，直接按 `target_uri`、`tags`、`since`/`until`、`filter` 筛选符合条件的上下文。

```bash
# 仅在记忆与资源的 L1 概览和 L2 正文中检索，并限制最近 7 天更新
ov find "发布冻结窗口" --context-type memory,resource -L 1,2 --after 7d --limit 20
```

### 4. 时间窗口与事件衰减保护

- **时间窗口**：`--after` / `--before`（HTTP 为 `since` / `until`，支持相对时间如 `48h`、`7d` 或 ISO-8601），按 `time_field`（默认 `updated_at`，可选 `created_at`）过滤。
- **事件时间衰减（`--events-time-decay-protection`）**：针对 `memory_type=events` 的事件记忆，在向量召回阶段（重排之前）按已索引 `updated_at` 施加指数衰减。设为 `"7d"` 表示 7 天保护期内维持原分、超出后平滑降权；设为 `"0"` 立即衰减；`list` 响应同时返回 `origin_score` 与 `time_score` 便于排查。

```bash
ov search "最近的架构决策" --session-id dev-101 --events-time-decay-protection 7d
```

## 关键词检索（BM25）、正则与路径通配

语义向量擅长概念泛化，但对**精确函数名、错误码、配置键、专有代号**往往不如词面匹配可靠。OpenViking 提供三档精确检索手段：

### 1. BM25 全文关键词检索

在远程 VikingDB 后端上，将 `search` 的 `--search-type` 设为 `keywords`，即可使用 BM25 全文召回，并支持通过 `--args` 调节 `bm25_k1`（`> 0`）与 `bm25_b`（`[0, 1]`），同样可叠加 `--uri`、`--tags` 与时间过滤：

```bash
# 精确召回函数名、错误码或术语
ov search "ERR_PATH_LOCK_TIMEOUT" --search-type keywords --uri viking://resources/docs

# 自定义 BM25 参数
ov search "SessionCompressorV3" --search-type keywords \
  --uri viking://resources/codebase \
  --args '{"bm25_k1":1.5,"bm25_b":0.75}'
```

### 2. 正则内容搜索（`grep`）与 `strict` 模式

`grep` 基于 Rust `regex` 逐行匹配正文，支持多条 `-u/--uri`（最多 10 条）、排除前缀 `-x`、忽略大小写 `-i`、上下文行 `-b`/`-a` 与 `--tags` 预过滤：

```bash
# 在多个目录内搜索配置项并带前后 2 行上下文，排除归档目录
ov grep "recall_rewrite_timeout_s" \
  -u viking://resources/docs -u viking://resources/codebase \
  -x viking://resources/docs/archive \
  -b 2 -a 2 --tags env=prod
```

- **默认索引加速**：开启全文索引时，`grep` 先用索引召回候选文件再做正则匹配，延迟极低（此时响应携带 `notice` 提示结果来自索引候选）。
- **`strict=true` 严格直扫**：要求 100% 完整扫描不漏检时，在 HTTP/SDK 中传入 `strict: true` 跳过索引候选直接扫描文件系统原文。

### 3. 通配符路径匹配（`glob`）

按 `*`、`**`、`?`、`[]` 匹配文件与目录路径，支持多根 URI、标签过滤以及通过 `-f/--fields` 返回元数据对象：

```bash
ov glob "**/SKILL.md" -u viking://~/skills -u viking://agent/skills -f uri,size,mtime,tags
```

## 上下文组装检索（`search --mode context`）

当 Agent 需要在每轮对话前**一次请求拿回可直接塞进 Prompt 的上下文**时，使用 `mode="context"` 替代手工拼装多条 `find` 结果：

```bash
curl -sS -X POST "http://127.0.0.1:1933/api/v1/search/search" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: $API_KEY" \
  -d '{
    "query": "继续刚才的权限重构",
    "mode": "context",
    "session_id": "cc-1a2b3c",
    "purpose": "coding",
    "max_tokens": 3000,
    "dedup_turns": 5,
    "events_time_decay_protection": "7d"
  }'
```

核心编排机制（详见[检索 API](../reference/api/retrieval.md#search-context-mode)）：
- **六桶配额与场景预设**：`purpose="coding"`（偏向 `resources` 与 `skills`）或 `purpose="chat"`（偏向 `events` 与 `entities`），也可通过 `quotas` 精细设置 `events`、`entities`、`preferences`、`experiences`、`resources`、`skills` 各自上限（某桶未用完的名额自动让渡给其他桶）。
- **Token 预算与逐级退档**：严格遵守 `max_tokens`（`64`–`32000`）；单条超出预算时按 `full → overview → abstract → uri` 逐级退档而非粗暴截断文本，返回可直接注入的 XML 块 `rendered`。
- **跨轮去重冷却（`dedup_turns`）**：已注入过的 URI 记录在 `{session_uri}/.recall_log.json`，在后续 N 次会话召回中自动跳过；也可通过 `exclude_uris` 临时排除指定目录子树。
- **Peer 权重与摘要重写**：支持 `peer_scope`（`actor`/`all`）与 `other_peer_penalty` 控制其他 Peer 命中权重；开启 `rewrite: true | "auto"` 时由服务端将候选压缩为精炼 `digest`，判定无关时返回空串且不污染去重日志。

## 多模态以图搜图与 Item 聚合检索

### 多模态以图搜图

服务端配置多模态 Embedding 模型后，`find` 和 `search` 支持通过 `--image`（HTTP 为 `image_url`）传入本地路径、`data:image/...;base64,...`、HTTP URL 或 `viking://` URI，默认检索 L2 叶子节点：

```bash
ov find --image ./arch-sketch.png --uri viking://resources/design-docs --limit 5
```

### Item Search（实体聚合检索）

在配置了 Item 字段的商业版 VikingDB 上，可将包含多份分块/多模态素材的目录声明为实体 Item（`as_item=true` + `item_attrs`），检索时按实体根聚合分块得分，避免同一个视频或长文档的多个分块占满返回列表：

```bash
# 声明实体目录并写入结构化属性
ov mkdir viking://resources/videos/harbor --as-item --item-attrs '{"city":"shanghai","year":"2026"}'

# 命中 L2 分块并按 max / sum 聚合回 L0 Item 根
ov find "港口日落" --uri viking://resources/videos -L 2 \
  --search-as-item --aggregation max
```

## 插件自动召回延迟调优

使用编码 Agent 插件的 Hook 自动召回时，最多会额外触发两次模型调用：**查询扩展（`recallQueryExpansion`）**与**召回压缩（`recallCompress`）**。若更看重低延迟，可在 `~/.openviking/ovcli.conf` 或环境变量中关闭这两项（检索、Token 预算与跨轮去重仍生效）：

```json
{
  "plugin": {
    "recallQueryExpansion": "off",
    "recallCompress": "off"
  }
}
```

- **`recallCompress` 模式**：`off`（默认，不压缩）、`server`（服务端摘要重写）、`client`（仅 Claude Code / Codex 本地压缩器）、`auto`（有本地压缩器优先本地，否则服务端）。环境变量 `OPENVIKING_RECALL_QUERY_EXPANSION` / `OPENVIKING_RECALL_COMPRESS` 优先于配置文件，`plugin.<harness>` 可覆盖单个客户端。
- **超时控制**：服务端默认为查询扩展 `5` 秒（`retrieval.recall_intent_timeout_s`）、摘要重写 `30` 秒（`retrieval.recall_rewrite_timeout_s`）；客户端可通过 `OPENVIKING_RECALL_CONTEXT_TIMEOUT_MS` 或 `plugin.recallContextTimeoutMs` 设置总超时上限（须大于服务端耗时之和且低于宿主 Hook 超时）。

## 相关文档

- [检索机制](../concepts/retrieval.md) — 意图分析、全局检索模式（`QUICK`/`THINKING`）与重排原理
- [检索 API](../reference/api/retrieval.md) — `find`、`search`、Item Search、`grep` 与 `glob` 完整契约
- [文件系统](filesystem.md) — `viking://` 目录组织与 `ov attrs set-tags` 标签管理
- [租户、用户与 Peer 隔离](tenancy-and-peers.md) — 多租户边界与 `actor_peer_id` 检索范围
- [客户端配置](../reference/config/client.md) — `ovcli.conf` 插件召回与超时参数
