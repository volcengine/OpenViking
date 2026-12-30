---
description: 使用 search --mode context 在单次服务端请求中按 Token 预算、六桶配额、渐进档位退档、跨轮去重冷却与服务端摘要重写组装 Agent 上下文，并调优插件自动召回延迟。
---

# 上下文组装与召回调优

在真实 Agent 循环中，只拿回一堆原始检索列表远远不够：你还需要控制 **Token 预算**、平衡**记忆/资源/技能配额**、避免**连续多轮重复注入相同内容**，并尽量压低每轮自动召回的延迟。

OpenViking 的 **`search --mode context`** 将这套上下文编排收敛到单次服务端请求中，直接返回可注入 Prompt 的 XML 块（`rendered`）或精炼摘要（`digest`）。完整参数契约见[检索 API（Context 模式）](../reference/api/retrieval.md#search-context-mode)。

```text
查询 + session_id
  → 有界查询扩展（query_expansion，最多 3 条）
  → 向量 / 关键词召回（含标签、时间衰减、Peer 权重）
  → 可选统一重排（retrieval.apply_rerank_to_context）
  → 六桶配额分配（purpose / quotas）+ 跨轮去重冷却（dedup_turns）
  → Token 预算裁剪与档位退档（full → overview → abstract → uri）
  → 可选服务端摘要重写（rewrite）→ 返回 rendered XML / digest + stats
```

## 快速调用示例

CLI 与 HTTP 调用：

```bash
# CLI 直接输出组装后的 rendered 文本（或非空 digest）；加 -o json 查看 entries 与 stats
ov search "继续刚才的权限重构" --mode context --session-id cc-1a2b3c \
  --events-time-decay-protection 7d
```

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
    "events_time_decay_protection": "7d",
    "rewrite": "auto"
  }'
```

> Context 模式面向全局上下文组装，不接受 `target_uri`、`read_content=true` 或 `args`（传入返回 `400`），并会忽略 `level`（由档位退档策略自动决定）。

## 六桶配额与场景预设

通过 `purpose` 一键选择场景配额，或通过 `quotas` 精细控制 6 类上下文的条数上限（设为 `0` 关闭该桶；某桶未用满的名额会自动让渡给其他高分桶）：

| 预设 `purpose` | `events` | `entities` | `preferences` | `experiences` | `resources` | `skills` | 适用场景 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **`coding`** | 1 | 2 | 1 | 1 | 3 | 2 | 编程与工程任务（侧重项目资料与技能） |
| **`chat`** | 3 | 3 | 1 | 1 | 1 | 1 | 对话与协作任务（侧重近期事件与实体记忆） |

- 传入自定义 `quotas` 时会忽略 `purpose` 与 `limit`。
- Skill 包在配额与去重之前自动合并为单条 `<包根>/SKILL.md`，避免同一个技能包的多个附件重复占坑。

### 系统级自定义配额（`context_quotas.json`） {#system-context-quotas}

账号 `ADMIN` 或 `ROOT` 可在 `viking://system/strategy/search/context_quotas.json` 中按 `purpose`（如 `default`、`coding`、`chat`）声明账号级配额桶（包括指向团队共享目录的自定义桶，如[团队经验编译](team-experiences.md)产出的 `team_experiences`）：

```json
{
  "default": {
    "events": { "uri": ["viking://~/memories/events"], "limit": 5 },
    "team_experiences": {
      "uri": ["viking://resources/team-experiences/"],
      "limit": 3,
      "min_score": 0.2
    }
  }
}
```

关键约束：
- **查找顺序**：精确匹配请求 `purpose` → 回退 `default` → 回退内置六桶；单次请求显式传入的 `quotas` 与 `score_threshold` 优先于系统配置。
- **字段边界**：每套 Profile 最多 `20` 个桶，每桶 `limit` 上限 `50`、`min_score` 范围 `[0.0, 1.0]`，文件大小上限 `64 KiB`；`uri` 支持 `viking://~/` 与路径变量，但禁止指向 `viking://system/...`。
- **缓存与权限**：仅 `ADMIN` 与 `ROOT` 可写入（所有角色可读），服务端按账号缓存 `30` 秒并在写入或删除时立即失效。

## Token 预算与渐进档位退档

`max_tokens` 控制最终组装结果的总 Token 上限（范围 `64`–`32000`，CJK 字符按 1.5 token/字、其余按字符数/4 估算）：

- **默认档位（`detail`）**：`events` 默认 `overview`（预算有余量可加深至 `full`）；`entities`、`preferences`、`experiences`、`resources`、`skills` 默认 `abstract`；可通过 `detail` 在全局或按类别指定最高档位（`"abstract"`、`"overview"`、`"full"`）。
- **逐级退档而非硬截断**：单条条目上限为 `max_tokens ÷ 候选数 × 2`。超出时按 **`full → overview → abstract → 裸 uri`** 逐级降档，保留完整语义与 URI 引用，绝不把一段 Markdown 从中间拦腰截断。

## 跨轮去重、Peer 权重与摘要重写

- **跨轮去重冷却（`dedup_turns`）**：设置 `0`–`100`（配合 `session_id`），已注入过的 URI 会记录在 `{session_uri}/.recall_log.json`，在后续 N 次会话召回中自动跳过；也可通过 `exclude_uris`（最多 200 条，目录 URI 自动排除整棵子树）做无状态排除。重写成功时，只有最终 `digest` 引用的 URI 进入冷却，未被引用的候选即使出现在 `entries` 和 `rendered` 中，也仍可在下一轮召回。如果客户端只展示 `rendered`，可关闭重写，让冷却覆盖完整的渲染内容。
- **Peer 作用域权重**：`peer_scope="actor"` 仅保留当前 Peer，`"all"` 包含全部 Peer 并通过 `other_peer_penalty` 对其他 Peer 命中施加分数折损。
- **服务端摘要重写（`rewrite`）**：设为 `true` 或 `"auto"`（`"auto"` 需配置 `query_planner`）时，由服务端将候选条目综合压缩为最多 `rewrite_max_bullets`（默认 `6`）条精炼 `digest`。若模型判定本轮候选与问题无关（`stats.rewrite == "no_relevant"`），`digest` 与 `rendered` 均返回空串且**不写入**去重日志。

## 调优 Agent 插件自动召回延迟

在已接入 OpenViking 插件的编码工具与框架（见[Agent 生态](../agents/overview.md)）中，Hook 自动召回底层调用 `search --mode context`，最多可能增加两次额外模型调用：**查询扩展（`recallQueryExpansion`）**与**召回压缩（`recallCompress`）**。

若优先追求极速响应，可关闭两项模型调用（检索、Token 预算与跨轮去重仍保持生效）：

```bash
export OPENVIKING_RECALL_QUERY_EXPANSION=off
export OPENVIKING_RECALL_COMPRESS=off
```

或在 `~/.openviking/ovcli.conf` 中持久化配置（`plugin.<harness>` 可覆盖单个客户端，环境变量优先级更高）：

```json
{
  "plugin": {
    "recallQueryExpansion": "off",
    "recallCompress": "off"
  }
}
```

### 压缩模式选择

| `recallCompress` 取值 | 行为 |
| --- | --- |
| `off`（默认） | 不做摘要重写，直接注入 `rendered` 上下文 |
| `server` | 请求 OpenViking 服务端执行 `rewrite` 摘要压缩 |
| `client` | 仅使用本地压缩器（Claude Code 的 `claude -p`、Codex 的 `codex exec`） |
| `auto` | 有本地压缩器时优先本地，否则回退服务端压缩 |

- 以上设置仅控制 **Hook 自动召回**（修改后重启对应 Agent 生效，无需改动服务端 `ov.conf`）；模型主动调用 MCP `search` 工具时遵循该次调用参数。旧环境变量 `OPENVIKING_RECALL_REWRITE` 仍作为 `OPENVIKING_RECALL_COMPRESS` 的别名生效。

### 超时预算配置

查询扩展、检索与摘要重写按顺序执行：
- **服务端默认超时**：查询扩展 `5` 秒（`retrieval.recall_intent_timeout_s`），摘要重写 `30` 秒（`retrieval.recall_rewrite_timeout_s`）。
- **客户端总超时**：通过 `OPENVIKING_RECALL_CONTEXT_TIMEOUT_MS` 或 `plugin.recallContextTimeoutMs` 设置。未显式设置时，带会话且开启查询扩展时默认不低于 `15` 秒，请求服务端摘要时不低于 `45` 秒。自定义上限应**大于服务端可能耗时之和，同时低于宿主 Agent 的 Hook 超时**（客户端提前超时会丢弃整份响应）。

## 相关文档

- [语义检索与多维过滤](retrieval.md) — `find`、`search(list)`、路径前缀、Tag 过滤与时间衰减
- [关键词、正则与路径搜索](keyword-and-pattern-search.md) — BM25 关键词、`grep` 与 `glob`
- [检索 API（Context 模式）](../reference/api/retrieval.md#search-context-mode) — 完整参数、响应 `stats` 与错误码
- [插件架构与开发规范](../agents/plugin-development.md) — 各编码工具与框架插件的召回与压缩能力对照
- [客户端配置](../reference/config/client.md) — `ovcli.conf` 插件参数完整说明
