---
description: 理解 OpenViking 的会话意图分析、全局向量检索、`find` 与 `search` 区别、内部检索模式及重排（Rerank）策略。
---

# 检索机制

OpenViking 在统一的双层存储（RAGFS + 向量/全文索引）之上执行全局检索，在召回前支持会话意图分析，在召回阶段统一叠加路径前缀、显式标签、时间衰减与 ACL 过滤，并在召回后执行可选的一次重排（Rerank）：

```text
查询 → 意图分析（可选）→ 路径/Tag/ACL 过滤 + 向量/BM25 召回（含事件衰减）→ 可选重排 → 排序 / 组装结果
```

## `find` 与 `search` 对比

| 维度 | `find` | `search` |
| --- | --- | --- |
| 会话上下文 | 不使用 | 可选（传入 `session_id` 时使用） |
| 意图分析 | 不使用 | `retrieval.enable_intent=true` 且会话有摘要或消息时调用 LLM |
| 查询数量 | 单条直接查询 | 0–5 条规划后的 `TypedQuery` |
| 内部检索模式 | 始终为 `QUICK` | 配置可用 Rerank 时自动启用 `THINKING`，否则 `QUICK` |
| 延迟 | 较低 | 取决于意图分析、规划查询数与重排 |
| 适用场景 | 简单直查 | 依赖上下文的复杂 Agent 任务 |

在 `search` 中，`limit` 作用于**每一条规划查询**；因此多条查询合并后的总结果数可能超过 `limit`，且当前不保证跨查询去重。

## 意图分析

当 `retrieval.enable_intent=true` 且会话包含压缩摘要或消息时，`IntentAnalyzer` 调用 `query_planner` 模型（未配置时回退到 `vlm`，见[服务端配置](../reference/config/server.md)），输入三项内容：

- 会话压缩摘要
- 最近 5 条消息
- 当前用户查询

输出 0–5 条 `TypedQuery`（包含重写后的 `query`、`context_type`、`intent` 及 1–5 级 `priority`）：

| 上下文类型 | 查询风格 | 示例 |
| --- | --- | --- |
| `skill` | 动词开头 | `"创建 RFC 文档"`、`"提取 PDF 表格"` |
| `resource` | 名词短语 | `"RFC 文档模板"`、`"API 使用指南"` |
| `memory` | 用户视角描述 | `"用户的代码规范偏好"` |

闲聊或问候会产出 `0` 条查询以跳过无谓检索；复杂任务则可同时拆出技能、资源与记忆多路查询。

## 全局检索与检索模式

`HierarchicalRetriever` 对每条查询执行一次全局向量搜索，由目标目录、上下文类型、ACL 权限、元数据过滤与可选 `level` 共同限定范围。未指定 `level` 时，文本查询直接命中 L0/L1/L2 记录——系统已移除目录优先队列、逐层递归遍历、父子分数传播与多轮收敛逻辑。

| 内部模式 | 向量召回候选数 | 重排（Rerank）行为 |
| --- | --- | --- |
| `QUICK` | `limit` | 不执行 |
| `THINKING`（已配置可用 Rerank） | `2 × limit` | 对召回候选执行一次重排，返回最多 `limit` 条 |
| `THINKING`（无可用 Rerank） | `limit` | 不执行 |

补充规则：

- **与 LLM 思考参数无关**：`QUICK` / `THINKING` 是检索层内部模式，不控制大模型的推理参数或意图分析。
- **Context 模式（`search(mode="context")`）**：通过 `find()` 召回候选（默认按向量分数排序）；当服务端启用 `retrieval.apply_rerank_to_context` 时，会在按配额与 Token 上限裁剪之前，结合原始查询及会话扩展查询，对合并后的候选集统一重排一次。
- **Hybrid 混合召回（`search_type="hybrid"`）**：同时执行 ANN 向量召回与 BM25 全文召回（各取 `limit` 或重排时的 `2×limit` 条），按 URI 去重后做归一化 RRF 融合（`k=60`），再统一重排；未配置重排或重排失败时返回融合分数。需要后端支持全文索引；`find` 仍只支持 semantic。
- **图像查询**：跳过文本重排，召回 `limit` 条候选；未显式指定 `level` 时默认搜索 `level=2`。

## 过滤边界、BM25 召回与事件时间衰减

- **路径前缀与多维过滤**：每条索引记录均绑定规范 `viking://` 路径、租户/ACL 归属、上下文类型、层级（L0/L1/L2）、`k=v` 标签与时间戳。检索先在索引侧按 `target_uri` 前缀、`tags`（AND）、`context_type`、`level`、时间窗及 `actor_peer_id` 边界收窄候选，确保“能搜到”与“能读到”一致。
- **语义向量 vs BM25 关键词**：`search` 默认走语义向量召回；在远程 VikingDB 上传入 `search_type="keywords"` 切换为 BM25 全文召回，适合精确术语、符号与错误码；传入 `search_type="hybrid"` 则同时使用 ANN 与 BM25 两路召回，归一化 RRF 融合后再重排（`grep` 同样优先复用全文索引候选，或以 `strict=true` 直扫文件系统）。
- **事件时间衰减时机**：`events_time_decay_protection` 作用于带 `memory_type=events` 的语义命中，在**向量召回阶段、模型重排之前**按已索引 `updated_at` 施加指数衰减（保护期内维持原分），并在 `list` 响应中保留召回阶段的 `origin_score` 与 `time_score`。

## 重排与分数阈值

重排仅作用于全局向量搜索已召回的候选集合，不会触发二次检索：

- **输入文本**：读取每条候选向量记录中存储的 `abstract` 字段。
- **纯分值排序**：重排可用时直接使用重排分数；未配置重排、调用失败或返回无效结果时回退为向量分数。系统不会将访问频次、更新时间或父目录分数混入排序。
- **阈值生效时机**：在重排之后执行过滤。显式传入的请求参数 `score_threshold` 对任意分数生效；省略时，`rerank.threshold` 仅过滤模型重排分数，向量分数仅要求大于 `0`。

HTTP 与 SDK 返回结构（`MatchedContext`、`FindResult`、`query_plan`）见[检索 API](../reference/api/retrieval.md)；路径索引、标签过滤、BM25 关键词检索与上下文组装用法见[检索指南](../features/retrieval.md)。

## 相关文档

- [上下文模型](context-model.md) — 五类上下文、统一检索范围与 L0/L1/L2 分层
- [上下文提取](extraction.md) — 所有写入入口如何转化为可检索的 L0/L1/L2 与向量索引
- [检索](../features/retrieval.md) — 路径前缀索引、Tag 过滤、BM25、上下文组装与 `grep`/`glob`
- [检索 API](../reference/api/retrieval.md) — `find`、`search`、Item Search 与多模态检索契约
- [服务端配置](../reference/config/server.md) — `query_planner`、`retrieval` 与 `rerank` 配置
