---
description: 使用 OpenViking 的路径前缀索引、显式 Tag 过滤、L0/L1/L2 层级、时间窗口与事件衰减、多模态以图搜图和 Item 聚合检索精准定位上下文。
---

# 语义检索与多维过滤

与传统扁平向量库不同，OpenViking 的检索建立在 `viking://` 虚拟文件系统与双层索引之上：**路径前缀索引**、**显式标签（Tag）**、**L0/L1/L2 层级**、**时间窗口与衰减**以及 **ACL / Peer 权限边界**统一作用于各类检索。

<RetrievalOverviewDiagram />

OpenViking 按场景提供三套核心检索能力（规则合规召回见[规则（Beta）](rules.md)）：

| 场景 | 推荐能力 | 详情指南 |
| --- | --- | --- |
| 按语义、路径、标签、时间或图片找资料 | `find` / `search(mode="list")` | **本页** |
| 精确搜函数名、错误码、正则或文件路径 | BM25 关键词 / `grep` / `glob` | [关键词、正则与路径搜索](keyword-and-pattern-search.md) |
| 为 Agent 每轮自动拼装带预算的 Prompt 上下文 | `search(mode="context")` + 插件召回调优 | [上下文组装与召回调优](context-assembly.md) |

完整 HTTP/SDK 参数与响应字段见[检索 API](../reference/api/retrieval.md)；意图分析与重排原理见[检索机制](../concepts/retrieval.md)。

## `find` 与 `search`（列表模式）怎么选

| 维度 | `find` | `search`（`mode="list"`） |
| --- | --- | --- |
| 会话意图分析与查询规划 | 不启用 | 传入 `session_id` 且 `retrieval.enable_intent=true` 时启用（0–5 条规划查询） |
| 重排（Rerank） | 永不重排（仅向量分） | 配置重排模型后可重排文本查询，图片查询需显式启用多模态重排 |
| 默认分数阈值 | 省略 `score_threshold` 时默认 `0` | 走重排路径默认 `rerank.threshold`（`0.1`），回退纯向量时默认 `0` |
| 纯过滤查询（省略 `query`） | 支持 | 不支持（须传 `query` 或 `image_url`） |
| 典型场景 | 简单直查、低延迟检索、以图搜图、纯条件筛选 | 依赖对话历史的复杂语义检索 |

## 路径前缀索引（`--uri` / `target_uri`）

每条索引记录都携带规范 `viking://` 路径。查询时直接把范围限定在单个项目目录、个人记忆子树或一组目录前缀（支持单条或多条 URI），并自动叠加 ACL 与 `--actor-peer-id` 单 Peer 视图过滤：

```bash
# 只在单个项目文档子树内检索，不扫全库
ov find "OAuth 回调地址校验规则" --uri viking://resources/auth-service

# 明确限定到当前用户的偏好记忆目录
ov find "代码评审输出格式偏好" --uri viking://~/memories/preferences

# 结合 --actor-peer-id 限定单一协作对象视图
ov --actor-peer-id review-agent find "历史评审意见" --uri viking://~/peers/review-agent
```

未传 `target_uri` 时，非 ROOT 身份默认检索当前用户空间（`viking://user/{user}`）与账号共享资源（`viking://resources`）。如需同时召回账号共享技能，显式加入 `viking://agent/skills`。

## 显式标签过滤（`--tags k=v`）

当业务维度横跨多个目录（例如团队、环境、项目阶段）时，先通过 `ov attrs set-tags` 或写入时打上 `k=v` 标签；检索时传入多个标签按 **AND** 组合过滤（保留输入大小写），`find`、`search`、`grep`、`glob` 全链路统一支持：

```bash
# 给目录子树批量打标签（见文件系统指南）
ov attrs set-tags viking://resources/auth-service --tags team=security,env=prod --recursive

# 语义检索叠加多标签 AND 过滤
ov find "密钥轮换步骤" --tags team=security,env=prod

# 结合会话检索与标签过滤
ov search "线上鉴权排障流程" --session-id ops-42 --tags team=security,env=prod
```

## 上下文类型、L0/L1/L2 层级与纯过滤查询

- **按上下文类型过滤（`--context-type`）**：限定 `resource`、`memory`、`skill` 或组合。
- **按层级控粒度（`-L` / `level`）**：`0` 命中目录 L0 摘要、`1` 命中目录 L1 概览、`2` 命中文件正文；配合 `--read-content` 可在 `list` 模式直接内联返回每条命中的完整可见正文（建议配合 `--limit` 控制响应体积）。
- **元数据与纯过滤（`--filter`）**：`find` 允许省略 `query`，直接按 `target_uri`、`tags`、`since`/`until`、`filter` 筛选符合条件的上下文条目。

```bash
# 仅检索最近 7 天更新的记忆与资源 L1/L2，并直接返回正文
ov find "发布冻结窗口" --context-type memory,resource -L 1,2 --after 7d --limit 10 --read-content
```

## 时间窗口与事件衰减保护

- **时间窗口**：`--after` / `--before`（HTTP 为 `since` / `until`，支持相对时间如 `48h`、`7d` 或 ISO-8601），按 `time_field`（默认 `updated_at`，可选 `created_at`）过滤。
- **事件时间衰减（`--events-time-decay-protection`）**：针对带 `memory_type=events` 标签的事件记忆，在向量召回阶段（模型重排之前）按已索引 `updated_at` 施加指数衰减。设为 `"7d"` 表示 7 天保护期内保留原分、超出后平滑降权；设为 `"0"` 立即衰减；`list` 响应在最终 `score` 外同时返回 `origin_score` 与 `time_score` 便于排查。

```bash
ov search "最近的架构决策" --session-id dev-101 --events-time-decay-protection 7d
```

## 多模态以图搜图与 Item 聚合检索

### 多模态以图搜图

服务端配置多模态 Embedding 模型后，`find` 与 `search` 支持通过 `--image`（HTTP 为 `image_url`）传入本地文件路径、`data:image/...;base64,...`、HTTP URL 或 `viking://` URI。图片查询默认跳过文本重排，只检索 L2 叶子节点。例如，可以用一张草图查找相似的设计文档。

```bash
ov find --image ./arch-sketch.png --uri viking://resources/design-docs --limit 5
```

#### 启用多模态重排

如果重排端点支持图片，可在服务端配置中为 `openai` 提供商设置 `input`。以下示例假设模型服务运行在本机的 8000 端口。

```json
{
  "rerank": {
    "provider": "openai",
    "api_base": "http://127.0.0.1:8000/rerank",
    "api_key": "your-endpoint-key",
    "model": "Qwen/Qwen3-VL-Reranker-2B",
    "input": "multimodal"
  }
}
```

`search(mode="list")` 会将查询图片和召回的 L2 图片文件发给重排端点。文本查询命中图片时，模型也能看到图片内容。服务按当前请求的权限读取候选图片，每个文件上限为 20 MiB，尺寸过大时使用预览图。无法读取的图片保留向量分数。

扁平协议用 `{"content": [...]}` 保留图文混合或多图查询。DashScope 原生协议每个输入只接受一个内容项，单图使用 `{"image": "..."}`。原生协议遇到混合或多图查询时，整批回退到向量分数。重排请求失败时也会回退。

`input` 默认为 `text`。`find` 和 `context` 模式的行为保持不变。图片召回仍需要多模态嵌入模型和匹配的索引向量。

### Item Search（实体聚合检索，Preview）

在配置了 Item 字段的商业版 VikingDB 集合上（本地开源索引返回 `501 UNIMPLEMENTED`），可将包含多份分块或视频/多模态素材的目录声明为实体 Item（`as_item=true` + `item_attrs`），检索时按实体根聚合 L2 分块得分，避免单个长文档或视频的多个分块占满结果列表：

```bash
# 声明实体目录并写入结构化属性（也支持在 add-resource / add-skill 时传入）
ov mkdir viking://resources/videos/harbor --as-item --item-attrs '{"city":"shanghai","year":"2026"}'

# 命中 L2 分块并按 max 或 sum 聚合回 L0 Item 根，可按 item_attrs 过滤
ov find "港口日落" --uri viking://resources/videos -L 2 \
  --search-as-item --aggregation max
```

Item Search 须提供 `query` 或 `image_url`（不支持纯过滤），跳过会话上下文，且与 `--read-content` 及事件时间衰减互斥。

## 相关文档

- [关键词、正则与路径搜索](keyword-and-pattern-search.md) — BM25 全文检索、`grep` 与 `glob`
- [上下文组装与召回调优](context-assembly.md) — `search --mode context` 预算组装与插件召回延迟调优
- [检索机制](../concepts/retrieval.md) — 意图分析、全局检索模式与重排原理
- [检索 API](../reference/api/retrieval.md) — 完整 HTTP 与多语言 SDK 契约
- [文件系统](filesystem.md) — `viking://` 目录管理与 `ov attrs set-tags`
